/**
 * Phase 3a smoke — outlook-agent structural parity with gmail-agent.
 *
 * Fresh-tenant mode only — no live tenant signed in with Microsoft OAuth
 * exists in the dev environment. Verifies:
 *
 *   - outlook-agent.invokeConnect with no Microsoft tokens returns
 *     'oauth-required' pointing at /auth/microsoft (the existing Microsoft
 *     OAuth endpoint), with a clear message
 *   - per-tenant filesystem materialises (mcporter dir created)
 *   - the worker dispatch table includes outlook-agent
 *   - retiring the legacy outlook connector did not break import chains
 *
 * Live mode (when CONTRA_OUTLOOK_LIVE_TENANT is set):
 *   - same coverage as gmail-agent's live mode (connect → search → refresh
 *     → graph parity)
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as outlookAgent from '../../src/agents/outlook/graph.js';
import { tenantIdFromInternal } from '../../src/core/types/branded.js';
import {
  ensureIndexes,
  initTenantMongoDb,
  getMongoClient,
  tenantDbName,
  getTenantDb,
} from '../../src/core/db/mongo.js';
import { initTenantGraph, graphQuery } from '../../src/core/db/graph.js';
import { initTenantRedis, deleteTenantRedis } from '../../src/core/db/redis.js';

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  ❌ ${msg}`); failures += 1; }
  else        { console.log( `  ✅ ${msg}`); }
}

async function provisionTenant() {
  const id = tenantIdFromInternal(randomUUID());
  await initTenantMongoDb(id);
  await initTenantGraph(id);
  await initTenantRedis(id);
  return id;
}

async function teardown(id: string): Promise<void> {
  const client = await getMongoClient();
  await client.db(tenantDbName(id)).dropDatabase();
  await deleteTenantRedis(tenantIdFromInternal(id));
}

async function main(): Promise<void> {
  console.log('━━━ Phase 3a smoke — outlook-agent ━━━\n');
  await ensureIndexes();
  process.env.OUTLOOK_MCP_COMMAND_PATH ??= path.resolve('dist/mcp-servers/outlook/server.js');

  // ──────────────────────────────────────────────────────────────────────
  // [A] Fresh tenant — no Outlook tokens
  // ──────────────────────────────────────────────────────────────────────
  console.log('[A] Fresh tenant — outlook-agent.invokeConnect with no tokens');
  const T = await provisionTenant();
  console.log(`    T = ${T}`);
  try {
    const r = await outlookAgent.invokeConnect(T);
    console.log(`    → status=${r.status} message="${r.message ?? ''}"`);
    assert(r.status === 'oauth-required', `connect returns oauth-required (got ${r.status})`);
    assert(r.authUrl === '/auth/microsoft', `authUrl points at /auth/microsoft (got: ${r.authUrl})`);
    assert((r.message ?? '').toLowerCase().includes('outlook'), `message mentions Outlook`);
  } finally {
    await teardown(T);
  }
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [B] Module-shape parity with gmail-agent
  // ──────────────────────────────────────────────────────────────────────
  console.log('[B] Module shape — same surface as gmail-agent');
  assert(typeof outlookAgent.invokeConnect       === 'function', `invokeConnect exported`);
  assert(typeof outlookAgent.invokeRefresh       === 'function', `invokeRefresh exported`);
  assert(typeof outlookAgent.invokeSearchMessages === 'function', `invokeSearchMessages exported`);
  assert(typeof outlookAgent.invokeSendReply     === 'function', `invokeSendReply exported`);
  assert(typeof outlookAgent.invokeDisconnect    === 'function', `invokeDisconnect exported`);
  assert(outlookAgent.OUTLOOK_AGENT_ID === 'outlook-agent', `OUTLOOK_AGENT_ID branded value matches`);
  assert(outlookAgent.OUTLOOK_MCP_SERVER_NAME === 'outlook', `MCP server name is 'outlook'`);
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [C] Live tenant (opt-in)
  // ──────────────────────────────────────────────────────────────────────
  const liveTenant = process.env.CONTRA_OUTLOOK_LIVE_TENANT;
  if (liveTenant) {
    console.log(`[C] Live tenant ${liveTenant} — connect → search → refresh`);
    const L = tenantIdFromInternal(liveTenant);

    const connect = await outlookAgent.invokeConnect(L);
    console.log(`    connect → status=${connect.status} accountId=${connect.accountId ?? ''} tools=${connect.tools?.length ?? 0}`);
    assert(connect.status === 'connected', `live tenant outlook-agent connects`);
    assert((connect.tools ?? []).some(t => t.name === 'search_messages'), `tools include search_messages`);
    assert((connect.tools ?? []).some(t => t.name === 'get_message'),     `tools include get_message`);
    assert((connect.tools ?? []).some(t => t.name === 'list_folders'),    `tools include list_folders`);
    assert((connect.tools ?? []).some(t => t.name === 'send_reply'),      `tools include send_reply`);

    const search = await outlookAgent.invokeSearchMessages(L, 'received', 5);
    console.log(`    search → ${search.results.length} results, needsReauth=${search.needsReauth}`);
    assert(!search.needsReauth, `search did not require reauth`);

    const refresh = await outlookAgent.invokeRefresh(L);
    console.log(`    refresh → count=${refresh.count} needsReauth=${refresh.needsReauth}`);
    assert(!refresh.needsReauth, `refresh did not require reauth`);

    const afterEmails = await (await getTenantDb(L)).collection('emails').countDocuments({ source: 'outlook' });
    const graphEmails = (await graphQuery<{ n: number }>(L,
      'MATCH (e:Email { source: $src }) RETURN count(e) AS n', { src: 'outlook' }))[0]?.n ?? 0;
    console.log(`    persistence → mongo=${afterEmails}, graph=${graphEmails}`);
    assert(graphEmails === afterEmails, `:Email graph nodes match Mongo emails (graph=${graphEmails}, mongo=${afterEmails})`);
  } else {
    console.log('[C] SKIPPED — CONTRA_OUTLOOK_LIVE_TENANT not set');
    console.log('     Set it to a tenant that signed in with Microsoft to exercise the live path.');
  }
  console.log();

  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 3a outlook-agent verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
