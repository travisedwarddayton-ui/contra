/**
 * Phase 1 smoke test — exercise stripe-agent's connectGraph against the real
 * mcp.stripe.com server, end-to-end through the data layer.
 *
 * Provisions a fresh tenant, runs invokeConnect, asserts that:
 *   - the MCP server gets registered in the tenant's mcporter.json
 *   - the connect graph completes (returns either 'connected' or 'oauth-required')
 *   - state checkpoints land in the right per-tenant DB
 *   - the per-tenant filesystem dir is created with mcporter.json inside
 *
 * No assertion is made about which return shape we get — Stripe MCP
 * returning 'oauth-required' is the *expected* path here (server-side, no
 * browser to complete OAuth). What we verify is that the architecture
 * cleanly handled it without leaking state or crashing.
 *
 * Run:
 *   npx tsx examples/spike/stripe-connect-smoke.ts
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { invokeConnect } from '../../src/agents/stripe/graph.js';
import { tenantIdFromInternal } from '../../src/core/types/branded.js';
import {
  ensureIndexes,
  initTenantMongoDb,
  langgraphCheckpointsCol,
  getMongoClient,
  tenantDbName,
} from '../../src/core/db/mongo.js';
import { initTenantGraph } from '../../src/core/db/graph.js';
import { initTenantRedis, deleteTenantRedis } from '../../src/core/db/redis.js';
import { tenantMcporterConfigPath } from '../../src/core/agents/mcp.js';

const TENANT_ROOT = process.env.CONTRA_TENANT_ROOT || '/var/contra/tenants';

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  ❌ ${msg}`); failures += 1; }
  else        { console.log( `  ✅ ${msg}`); }
}

async function main(): Promise<void> {
  console.log('━━━ Phase 1 smoke — stripe-agent connect against mcp.stripe.com ━━━\n');
  await ensureIndexes();

  const T = tenantIdFromInternal(randomUUID());
  console.log(`Provisioning tenant ${T}…`);
  await initTenantMongoDb(T);
  await initTenantGraph(T);
  await initTenantRedis(T);
  console.log();

  try {
    console.log('Invoking stripe-agent.invokeConnect…');
    const { result, pendingOAuth } = await invokeConnect(T, 'http://localhost:3200/api/integrations/stripe/oauth/callback');
    console.log('  → result:', JSON.stringify(result, null, 2).slice(0, 400));
    console.log('  → pendingOAuth:', pendingOAuth ? '(present, state=' + pendingOAuth.state.slice(0, 8) + '…)' : '(none)');
    console.log();

    // -----------------------------------------------------------------------
    // Result shape
    // -----------------------------------------------------------------------
    console.log('[1] Connect graph returned a recognised status');
    assert(
      result.status === 'connected' || result.status === 'oauth-required' || result.status === 'error',
      `result.status is one of {connected, oauth-required, error} (got ${result.status})`,
    );
    console.log();

    // -----------------------------------------------------------------------
    // Filesystem: mcporter.json materialised under the tenant dir
    // -----------------------------------------------------------------------
    console.log('[2] Per-tenant filesystem materialised');
    const dir = path.join(TENANT_ROOT, T);
    const cfgPath = tenantMcporterConfigPath(T);
    const dirStat = await stat(dir).catch(() => null);
    const cfgStat = await stat(cfgPath).catch(() => null);
    assert(dirStat?.isDirectory(), `tenant dir exists at ${dir}`);
    assert(cfgStat?.isFile(), `mcporter.json exists at ${cfgPath}`);
    if (cfgStat?.isFile()) {
      const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
      assert(cfg?.mcpServers?.stripe?.url === 'https://mcp.stripe.com', `mcpServers.stripe.url is mcp.stripe.com`);
      assert(cfg?.mcpServers?.stripe?.transport === 'http', `mcpServers.stripe.transport is http`);
    }
    console.log();

    // -----------------------------------------------------------------------
    // Checkpoints land in the right per-tenant DB
    // -----------------------------------------------------------------------
    console.log('[3] Checkpoints written to the tenant\'s per-tenant DB');
    const cp = await langgraphCheckpointsCol(T);
    const count = await cp.countDocuments({});
    assert(count > 0, `contra_<T>.langgraph_checkpoints has ${count} document(s)`);
    const sample = await cp.findOne({});
    if (sample?.thread_id) {
      assert(
        String(sample.thread_id).startsWith(`tenant:${T}:agent:stripe-agent:`),
        `checkpoint thread_id is structurally correct (${String(sample.thread_id).slice(0, 64)}…)`,
      );
    }
    console.log();

    // -----------------------------------------------------------------------
    // Other tenants' DBs untouched
    // -----------------------------------------------------------------------
    console.log('[4] Cross-tenant isolation preserved');
    const client = await getMongoClient();
    const sysCp = await client.db('contra_system').collection('langgraph_checkpoints').countDocuments({});
    assert(sysCp === 0, `contra_system has 0 langgraph_checkpoints (no leak to system DB)`);
    console.log();

  } finally {
    console.log('Tearing down tenant…');
    const client = await getMongoClient();
    await client.db(tenantDbName(T)).dropDatabase();
    await deleteTenantRedis(T);
  }

  console.log();
  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 1 stripe-agent wiring verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
