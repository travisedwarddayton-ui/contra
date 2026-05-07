/**
 * Phase 0 spike audit — proves rev-4's tenant-isolation claim.
 *
 * Procedure:
 *   1. Provision two fresh tenants (T1, T2)
 *   2. Invoke the spike graph for both, INTERLEAVED on the same Node process
 *      (Promise.all — same event loop, same heap)
 *   3. Assert: each result's summary.tenantId matches its caller's tenantId
 *   4. Assert: each tenant's charges contain ONLY their own tenantId in row data
 *   5. Assert: T1's checkpoints land in contra_<T1>.langgraph_checkpoints,
 *              T2's in contra_<T2>.langgraph_checkpoints, never crossed
 *   6. Assert: the thread_id of each run starts with `tenant:<that-tenant>:`
 *
 * Run with:
 *   npx tsx examples/spike/audit-tenant-isolation.ts
 *
 * Exits 0 on success, 1 on any failed assertion.
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { invokeSpike } from './agent.js';
import {
  tenantIdFromInternal,
  type TenantId,
} from '../../src/core/types/branded.js';
import { tenantIdFromThreadId } from '../../src/core/agents/thread-id.js';
import { ensureIndexes, getMongoClient, tenantDbName } from '../../src/core/db/mongo.js';
import { initTenantMongoDb, langgraphCheckpointsCol } from '../../src/core/db/mongo.js';
import { initTenantGraph } from '../../src/core/db/graph.js';
import { initTenantRedis, deleteTenantRedis } from '../../src/core/db/redis.js';

// ---------------------------------------------------------------------------
// Assertion helpers — keep them tiny and explicit
// ---------------------------------------------------------------------------

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error(`  ❌ ${msg}`);
    failures += 1;
  } else {
    console.log(`  ✅ ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// Fixture lifecycle — fresh tenants every run
// ---------------------------------------------------------------------------

async function provisionTenant(): Promise<TenantId> {
  const id = tenantIdFromInternal(randomUUID());
  await initTenantMongoDb(id);
  await initTenantGraph(id);
  await initTenantRedis(id);
  return id;
}

async function teardown(tenantId: TenantId): Promise<void> {
  const client = await getMongoClient();
  await client.db(tenantDbName(tenantId)).dropDatabase();
  await deleteTenantRedis(tenantId);
  // FalkorDB graph teardown is best-effort (already exists logic), skip.
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('━━━ Phase 0 spike — tenant isolation audit ━━━\n');
  await ensureIndexes();

  console.log('Provisioning two fresh tenants…');
  const T1 = await provisionTenant();
  const T2 = await provisionTenant();
  console.log(`  T1 = ${T1}`);
  console.log(`  T2 = ${T2}\n`);

  try {
    console.log('Invoking spike graph for both tenants concurrently (Promise.all)…');
    const [r1, r2] = await Promise.all([
      invokeSpike(T1),
      invokeSpike(T2),
    ]);
    console.log();

    // -------------------------------------------------------------------------
    // Assertion 1: summary.tenantId matches caller
    // -------------------------------------------------------------------------
    console.log('[1] Result summary tenantId matches caller');
    assert(r1.result.summary?.tenantId === T1, `T1 summary tenantId = T1`);
    assert(r2.result.summary?.tenantId === T2, `T2 summary tenantId = T2`);
    assert(r1.result.summary?.tenantId !== T2, `T1 summary did NOT receive T2's id`);
    assert(r2.result.summary?.tenantId !== T1, `T2 summary did NOT receive T1's id`);
    console.log();

    // -------------------------------------------------------------------------
    // Assertion 2: per-row tenantId unmixed
    // -------------------------------------------------------------------------
    console.log('[2] Charge rows belong only to their tenant');
    assert(
      r1.result.charges.every(c => c.tenantId === T1),
      `all T1 charges carry T1.tenantId (${r1.result.charges.length} rows)`,
    );
    assert(
      r2.result.charges.every(c => c.tenantId === T2),
      `all T2 charges carry T2.tenantId (${r2.result.charges.length} rows)`,
    );
    assert(
      !r1.result.charges.some(c => c.tenantId === T2),
      `T1 charges contain NO T2 rows`,
    );
    assert(
      !r2.result.charges.some(c => c.tenantId === T1),
      `T2 charges contain NO T1 rows`,
    );
    console.log();

    // -------------------------------------------------------------------------
    // Assertion 3: thread_id structurally encodes the right tenant
    // -------------------------------------------------------------------------
    console.log('[3] thread_id structurally encodes tenant');
    assert(
      r1.thread_id.startsWith(`tenant:${T1}:`),
      `T1 thread_id starts with tenant:T1: (got: ${r1.thread_id.slice(0, 60)}…)`,
    );
    assert(
      r2.thread_id.startsWith(`tenant:${T2}:`),
      `T2 thread_id starts with tenant:T2: (got: ${r2.thread_id.slice(0, 60)}…)`,
    );
    assert(tenantIdFromThreadId(r1.thread_id) === T1, `parseThreadId(r1) → T1`);
    assert(tenantIdFromThreadId(r2.thread_id) === T2, `parseThreadId(r2) → T2`);
    console.log();

    // -------------------------------------------------------------------------
    // Assertion 4: checkpoints land in the right per-tenant DB
    // -------------------------------------------------------------------------
    console.log('[4] Checkpoints land in the correct per-tenant Mongo DB');
    const t1Cp = await langgraphCheckpointsCol(T1);
    const t2Cp = await langgraphCheckpointsCol(T2);

    const t1Count = await t1Cp.countDocuments({ thread_id: r1.thread_id });
    const t2Count = await t2Cp.countDocuments({ thread_id: r2.thread_id });
    const t1HasT2 = await t1Cp.countDocuments({ thread_id: r2.thread_id });
    const t2HasT1 = await t2Cp.countDocuments({ thread_id: r1.thread_id });

    assert(t1Count > 0, `T1's checkpoints exist in contra_<T1> (${t1Count} docs)`);
    assert(t2Count > 0, `T2's checkpoints exist in contra_<T2> (${t2Count} docs)`);
    assert(t1HasT2 === 0, `contra_<T1> has 0 documents matching T2's thread_id`);
    assert(t2HasT1 === 0, `contra_<T2> has 0 documents matching T1's thread_id`);
    console.log();

    // -------------------------------------------------------------------------
    // Assertion 5: the calculated totals are tenant-distinct (no value bleed)
    // -------------------------------------------------------------------------
    console.log('[5] Aggregated totals are tenant-distinct');
    const t1Total = r1.result.summary?.totalCents ?? -1;
    const t2Total = r2.result.summary?.totalCents ?? -1;
    assert(t1Total !== t2Total, `T1 total ($${t1Total / 100}) ≠ T2 total ($${t2Total / 100})`);
    console.log();

  } finally {
    console.log('Tearing down test tenants…');
    await teardown(T1);
    await teardown(T2);
  }

  console.log();
  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — rev-4 isolation contract verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED — rev-4 isolation NOT verified ━━━`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Audit crashed:', err);
  process.exit(2);
});
