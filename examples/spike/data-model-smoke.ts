/**
 * Phase 2.5 smoke — data-model alignment + channel-binding lifecycle.
 *
 * Asserts:
 *
 *   [A] Every tenant gets the same base tables (the user's invariant).
 *       Provision two fresh tenants, snapshot the collection list + graph
 *       node labels for each, assert identical.
 *
 *   [B] Refactored agents persist to BOTH Mongo and FalkorDB.
 *       Run holded-agent against the real API, then verify:
 *         - Mongo `transactions` collection has the canonical rows
 *         - Mongo `parties` collection has the derived counterparties
 *         - FalkorDB graph has :Transaction and :Party nodes
 *         - WITH_PARTY edges exist between matching pairs
 *
 *   [C] Channel-binding lifecycle.
 *       Bind a Slack channel to tenant T, verify resolveTenantForChannel
 *       returns T, verify cross-tenant resolution returns null. Unbind,
 *       verify resolution now returns null.
 *
 *   [D] Cards declared in RUNTIME_COLLECTIONS auto-provision the indexes.
 *       The cards collection on a fresh tenant should have the indexes
 *       declared in schema.ts, not the inline ones we removed.
 *
 *   [E] Cross-tenant isolation preserved across all the new persistence paths.
 *
 * Run:
 *   HOLDED_API_KEY=… npx tsx examples/spike/data-model-smoke.ts
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as holdedAgent from '../../src/agents/holded/graph.js';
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
import {
  bindTenantChannel,
  unbindTenantChannel,
  resolveTenantForChannel,
  listTenantChannels,
} from '../../src/core/channels/openclaw-bridge.js';
import { ENTITIES, RUNTIME_COLLECTIONS } from '../../src/core/db/schema.js';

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

async function teardown(t: string): Promise<void> {
  const client = await getMongoClient();
  await client.db(tenantDbName(t)).dropDatabase();
  await deleteTenantRedis(tenantIdFromInternal(t));
}

async function main(): Promise<void> {
  console.log('━━━ Phase 2.5 smoke — data-model alignment + channel-binding ━━━\n');
  await ensureIndexes();
  process.env.HOLDED_MCP_COMMAND_PATH ??= path.resolve('dist/mcp-servers/holded/server.js');

  const T1 = await provisionTenant();
  const T2 = await provisionTenant();
  console.log(`  T1 = ${T1}`);
  console.log(`  T2 = ${T2}\n`);

  try {
    // ──────────────────────────────────────────────────────────────────────
    // [A] Every tenant has the same base tables
    // ──────────────────────────────────────────────────────────────────────
    console.log('[A] Every tenant has the same base tables (Mongo + Graph)');
    const client = await getMongoClient();
    const T1Cols = (await client.db(tenantDbName(T1)).listCollections().toArray()).map(c => c.name).sort();
    const T2Cols = (await client.db(tenantDbName(T2)).listCollections().toArray()).map(c => c.name).sort();
    assert(JSON.stringify(T1Cols) === JSON.stringify(T2Cols),
      `Mongo collection list identical across tenants (T1=${T1Cols.length}, T2=${T2Cols.length})`);

    const expectedEntities = ENTITIES.map(e => e.mongoCollection);
    const expectedRuntime  = RUNTIME_COLLECTIONS.map(r => r.collection);
    for (const c of expectedEntities) {
      assert(T1Cols.includes(c), `T1 has entity collection: ${c}`);
    }
    for (const c of expectedRuntime) {
      assert(T1Cols.includes(c), `T1 has runtime collection: ${c}`);
    }

    // Same check for graph node labels (post-init the graph has the indexed labels)
    const T1Labels = (await graphQuery<{ name: string }>(T1, 'CALL db.labels() YIELD label RETURN label AS name'))
      .map(r => r.name).sort();
    const T2Labels = (await graphQuery<{ name: string }>(T2, 'CALL db.labels() YIELD label RETURN label AS name'))
      .map(r => r.name).sort();
    assert(JSON.stringify(T1Labels) === JSON.stringify(T2Labels),
      `FalkorDB label list identical across tenants (T1=${T1Labels.length}, T2=${T2Labels.length})`);
    console.log();

    // ──────────────────────────────────────────────────────────────────────
    // [B] Agents persist to BOTH Mongo and FalkorDB
    // ──────────────────────────────────────────────────────────────────────
    if (process.env.HOLDED_API_KEY) {
      console.log('[B] holded-agent persists canonical to Mongo + FalkorDB graph');
      const connectResult = await holdedAgent.invokeConnect(T1, process.env.HOLDED_API_KEY);
      assert(connectResult.status === 'connected', `holded-agent connected for T1`);

      // Pull a wider window — give us a real chance of having data even on
      // a quiet account.
      const r = await holdedAgent.invokeSummarizeCashflow(T1, 365);
      console.log(`    → fetched ${r.canonical.length} canonical transactions over 365 days`);

      const t1Db = await getTenantDb(T1);
      const txnCount    = await t1Db.collection('transactions').countDocuments({ source: 'holded' });
      const partyCount  = await t1Db.collection('parties').countDocuments({ source: 'holded' });

      assert(txnCount === r.canonical.length,
        `Mongo transactions count matches canonical (Mongo=${txnCount}, canonical=${r.canonical.length})`);

      const txnsWithParty = r.canonical.filter(t => t.partyId !== null).length;
      assert(partyCount >= 0 && partyCount <= txnsWithParty,
        `Mongo parties count is bounded by transactions-with-party (parties=${partyCount}, with-party=${txnsWithParty})`);

      // Graph side: nodes
      const txNodes = (await graphQuery<{ n: number }>(T1,
        'MATCH (t:Transaction { source: $src }) RETURN count(t) AS n',
        { src: 'holded' }))[0]?.n ?? 0;
      const partyNodes = (await graphQuery<{ n: number }>(T1,
        'MATCH (p:Party { source: $src }) RETURN count(p) AS n',
        { src: 'holded' }))[0]?.n ?? 0;

      assert(txNodes === txnCount,
        `FalkorDB :Transaction nodes match Mongo rows (graph=${txNodes}, mongo=${txnCount})`);
      assert(partyNodes === partyCount,
        `FalkorDB :Party nodes match Mongo rows (graph=${partyNodes}, mongo=${partyCount})`);

      // WITH_PARTY edges
      if (txnsWithParty > 0) {
        const edges = (await graphQuery<{ n: number }>(T1,
          'MATCH (:Transaction)-[r:WITH_PARTY]->(:Party) RETURN count(r) AS n'))[0]?.n ?? 0;
        assert(edges === txnsWithParty,
          `WITH_PARTY edges match transactions-with-party (edges=${edges}, expected=${txnsWithParty})`);
      } else {
        console.log('  ℹ️  No transactions with partyId in the data — edge assertion skipped');
      }
      console.log();
    } else {
      console.log('[B] SKIPPED — HOLDED_API_KEY not set; can\'t exercise the persistence path');
      console.log();
    }

    // ──────────────────────────────────────────────────────────────────────
    // [C] Channel-binding lifecycle
    // ──────────────────────────────────────────────────────────────────────
    console.log('[C] Channel-binding lifecycle');
    const slackAccount = `T_TEST:C_TEST_${randomUUID().slice(0, 8)}`;
    await bindTenantChannel({
      tenantId:         T1,
      channel:          'slack',
      channelAccount:   slackAccount,
      defaultRecipient: 'C123CHANNEL',
    });

    const resolved = await resolveTenantForChannel('slack', slackAccount);
    assert(resolved === T1, `resolveTenantForChannel returns T1 for the bound account`);

    const resolvedT2 = await resolveTenantForChannel('slack', `T_TEST:C_DOES_NOT_EXIST`);
    assert(resolvedT2 === null, `unbound channel resolves to null (no implicit tenant)`);

    const list = await listTenantChannels(T1);
    assert(list.length >= 1, `listTenantChannels returns the binding (got ${list.length})`);
    assert(list.some(b => b.channelAccount === slackAccount), `listed binding includes the new channel`);

    await unbindTenantChannel('slack', slackAccount);
    const afterUnbind = await resolveTenantForChannel('slack', slackAccount);
    assert(afterUnbind === null, `after unbind, resolution returns null`);
    console.log();

    // ──────────────────────────────────────────────────────────────────────
    // [D] Cards collection has its declared indexes
    // ──────────────────────────────────────────────────────────────────────
    console.log('[D] Cards collection auto-provisions schema-declared indexes');
    const cardsIdx = await client.db(tenantDbName(T1)).collection('cards').indexes();
    const idxNames = cardsIdx.map(i => i.name).sort();
    assert(idxNames.some(n => n?.startsWith('cardId_1')),
      `cards has cardId unique index (got: ${idxNames.join(', ')})`);
    assert(idxNames.some(n => n?.includes('emittedAt')),
      `cards has emittedAt index`);
    assert(idxNames.some(n => n?.includes('sources')),
      `cards has provenance.sources reverse-lookup index`);
    console.log();

    // ──────────────────────────────────────────────────────────────────────
    // [E] Cross-tenant isolation across the new persistence paths
    // ──────────────────────────────────────────────────────────────────────
    console.log('[E] Cross-tenant isolation across new persistence paths');
    if (process.env.HOLDED_API_KEY) {
      const t2Db = await getTenantDb(T2);
      const t2Txns    = await t2Db.collection('transactions').countDocuments({});
      const t2Parties = await t2Db.collection('parties').countDocuments({});
      assert(t2Txns === 0,    `T2 has 0 transactions (T1's holded data didn't leak)`);
      assert(t2Parties === 0, `T2 has 0 parties (T1's holded data didn't leak)`);
      const t2Edges = (await graphQuery<{ n: number }>(T2,
        'MATCH ()-[r:WITH_PARTY]->() RETURN count(r) AS n'))[0]?.n ?? 0;
      assert(t2Edges === 0, `T2 graph has 0 WITH_PARTY edges`);
    }
    const sysTxns = await client.db('contra_system').collection('transactions').countDocuments({});
    assert(sysTxns === 0, `system DB has 0 transactions (no leak)`);
    console.log();

  } finally {
    console.log('Tearing down test tenants…');
    await teardown(T1);
    await teardown(T2);
  }

  console.log();
  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 2.5 data model + channel binding verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
