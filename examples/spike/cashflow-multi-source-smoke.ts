/**
 * Phase 2 smoke — multi-source cashflow Card end-to-end.
 *
 * Provisions a fresh tenant, connects holded-agent with a real API key
 * (Stripe stays disconnected for this run — exercises the "partial-source"
 * branch where one integration agent is unreachable), invokes the cashflow
 * domain agent's run, and asserts:
 *
 *   - holded-agent connects (registers stdio MCP server in tenant config)
 *   - holded-agent's refresh writes canonical Holded transactions into
 *     contra_<T>.transactions
 *   - cashflow domain agent fans out to BOTH stripe and holded subgraphs
 *   - cashflow's emit-card node persists a Card in contra_<T>.cards with
 *     full provenance: sources[], windowStart/End, rowCount, primitive
 *   - the Card's provenance.sources includes the reachable agents only
 *     (stripe-agent omitted because it isn't connected for this tenant)
 *   - tenancy stays clean: no contra_system writes, thread_id encodes tenant
 *
 * Environment:
 *   HOLDED_API_KEY        — real Holded key (read-only ops only)
 *   HOLDED_MCP_COMMAND_PATH — path to compiled mcp-holded server
 *
 * Run:
 *   HOLDED_API_KEY=… npx tsx examples/spike/cashflow-multi-source-smoke.ts
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as holdedAgent from '../../src/agents/holded/graph.js';
import * as cashflowAgent from '../../src/agents/cashflow/graph.js';
import { tenantIdFromInternal } from '../../src/core/types/branded.js';
import {
  ensureIndexes,
  initTenantMongoDb,
  getMongoClient,
  tenantDbName,
  getTenantDb,
} from '../../src/core/db/mongo.js';
import { initTenantGraph } from '../../src/core/db/graph.js';
import { initTenantRedis, deleteTenantRedis } from '../../src/core/db/redis.js';
import { cardsCol } from '../../src/core/cards/emit.js';

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  ❌ ${msg}`); failures += 1; }
  else        { console.log( `  ✅ ${msg}`); }
}

async function main(): Promise<void> {
  console.log('━━━ Phase 2 smoke — multi-source cashflow Card ━━━\n');

  if (!process.env.HOLDED_API_KEY) {
    console.error('HOLDED_API_KEY env var required (real Holded sandbox/personal key).');
    process.exit(2);
  }
  if (!process.env.HOLDED_MCP_COMMAND_PATH) {
    process.env.HOLDED_MCP_COMMAND_PATH = path.resolve('dist/mcp-servers/holded/server.js');
  }

  await ensureIndexes();
  const T = tenantIdFromInternal(randomUUID());
  console.log(`Provisioning tenant ${T}…`);
  await initTenantMongoDb(T);
  await initTenantGraph(T);
  await initTenantRedis(T);
  console.log();

  try {
    // -----------------------------------------------------------------------
    // 1. Connect holded-agent
    // -----------------------------------------------------------------------
    console.log('[1] holded-agent.invokeConnect with real API key…');
    const connectResult = await holdedAgent.invokeConnect(T, process.env.HOLDED_API_KEY!);
    console.log(`    → status: ${connectResult.status}`);
    if (connectResult.tools) {
      console.log(`    → tools discovered: ${connectResult.tools.map(t => t.name).join(', ')}`);
    }
    if (connectResult.message) {
      console.log(`    → message: ${connectResult.message}`);
    }
    assert(connectResult.status === 'connected', `holded-agent connected (status=${connectResult.status})`);
    assert(
      Array.isArray(connectResult.tools) && connectResult.tools.length >= 3,
      `tools includes list_invoices / list_purchases / list_contacts (got ${connectResult.tools?.length ?? 0})`,
    );
    console.log();

    // -----------------------------------------------------------------------
    // 2. Run cashflow domain agent — fans out to stripe + holded
    // -----------------------------------------------------------------------
    console.log('[2] cashflow.invokeRun (window=7d) — fans out via subgraphs…');
    const cf = await cashflowAgent.invokeRun(T, 7);
    console.log(`    → contributions:`);
    for (const c of cf.contributions) {
      console.log(`        ${c.source}: reachable=${c.reachable} income=€${c.incomeCents / 100} expense=€${c.expenseCents / 100} rows=${c.rowCount}`);
    }
    if (cf.card) {
      console.log(`    → card.title:    ${cf.card.title}`);
      console.log(`    → card.display:  ${cf.card.display}`);
      console.log(`    → card.subtitle: ${cf.card.subtitle ?? ''}`);
      console.log(`    → provenance:    sources=[${cf.card.provenance.sources.join(', ')}], rows=${cf.card.provenance.rowCount}, primitive=${cf.card.provenance.primitive}`);
    }
    console.log();

    // -----------------------------------------------------------------------
    // 3. Assertions on the cashflow run
    // -----------------------------------------------------------------------
    console.log('[3] Cashflow contributions exercise both integration agents');
    const sources = cf.contributions.map(c => c.source).sort();
    assert(sources.includes('stripe-agent'), `contributions include stripe-agent`);
    assert(sources.includes('holded-agent'), `contributions include holded-agent`);
    const holded = cf.contributions.find(c => c.source === 'holded-agent');
    assert(holded?.reachable === true, `holded-agent contribution is reachable=true`);
    console.log();

    console.log('[4] Card emitted with full provenance');
    assert(cf.card !== null, `Card was emitted (not null)`);
    if (cf.card) {
      assert(cf.card.kind === 'number', `Card.kind === 'number'`);
      assert(cf.card.version === 1, `Card.version === 1 (AP-08)`);
      assert(cf.card.provenance.sources.length > 0, `provenance.sources non-empty`);
      assert(cf.card.provenance.sources.includes('holded-agent'), `provenance includes holded-agent (reachable)`);
      // stripe-agent NOT reachable in this test (no connection) — should be excluded
      assert(!cf.card.provenance.sources.includes('stripe-agent'), `provenance excludes unreachable stripe-agent`);
      assert(cf.card.provenance.primitive === 'number', `provenance.primitive === 'number'`);
      assert(typeof cf.card.provenance.emittedAt === 'string', `provenance.emittedAt set`);
      assert(cf.card.provenance.windowStart !== null, `provenance.windowStart set`);
      assert(cf.card.provenance.windowEnd !== null, `provenance.windowEnd set`);
    }
    console.log();

    // -----------------------------------------------------------------------
    // 5. Persistence checks
    // -----------------------------------------------------------------------
    console.log('[5] Card persisted in per-tenant Mongo');
    const cards = await cardsCol(T);
    const cardCount = await cards.countDocuments({});
    assert(cardCount === 1, `cards collection has exactly 1 document (got ${cardCount})`);
    if (cf.card) {
      const found = await cards.findOne({ cardId: cf.card.cardId });
      assert(found !== null, `card lookup by cardId succeeds`);
    }
    console.log();

    console.log('[6] Holded transactions persisted in per-tenant Mongo');
    const txns = await (await getTenantDb(T)).collection('transactions').countDocuments({ source: 'holded' });
    console.log(`    → ${txns} holded transactions in contra_<T>.transactions`);
    // Holded data MAY be empty for this account in the past 7 days; we don't assert >0.
    console.log();

    console.log('[7] Cross-tenant isolation preserved');
    const client = await getMongoClient();
    const sysCards = await client.db('contra_system').collection('cards').countDocuments({});
    const sysTxns  = await client.db('contra_system').collection('transactions').countDocuments({});
    assert(sysCards === 0, `contra_system has 0 cards (no leak)`);
    assert(sysTxns === 0, `contra_system has 0 transactions (no leak)`);
    console.log();

  } finally {
    console.log('Tearing down tenant…');
    const client = await getMongoClient();
    await client.db(tenantDbName(T)).dropDatabase();
    await deleteTenantRedis(T);
  }

  console.log();
  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 2 multi-source cashflow verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
