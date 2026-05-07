/**
 * Phase 0 spike — minimal LangGraph agent proving the rev-4 pattern.
 *
 * Goal: validate the load-bearing claim of ADR 0001:
 *   "thread_id structurally enforces tenant boundary; concurrent invocations
 *    on the same Express process don't cross-contaminate state."
 *
 * This is intentionally minimal:
 *   - No real MCP tool calls (those land in Phase 1 with stripe-agent)
 *   - "Fetch" node returns tenant-specific synthetic data
 *   - "Summarize" node aggregates it into a Card-shaped result
 *   - MongoDBSaver checkpointer is bound to the tenant's DB by construction
 *
 * Two assertions matter:
 *   1. Each invocation's checkpoints land in contra_<that-tenant>, never the wrong DB
 *   2. Concurrent invocations on different tenants don't see each other's state
 *
 * Both are exercised by `audit-tenant-isolation.ts`.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { compileFor as compileForTenant, invokeAgent } from '../../src/core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../src/core/types/branded.js';

// ---------------------------------------------------------------------------
// State definition — tenantId is required and read-only inside nodes
// ---------------------------------------------------------------------------

export const SpikeState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  window:   Annotation<string>({ default: () => '7d', reducer: (_, v) => v }),
  charges:  Annotation<Array<{ id: string; amount: number; tenantId: TenantId }>>({
    default: () => [],
    reducer: (_, v) => v,
  }),
  summary:  Annotation<{ count: number; totalCents: number; tenantId: TenantId } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
});

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/**
 * "Fetch" — returns tenant-specific synthetic charges. In Phase 1 this becomes
 * an mcporter call to mcp.stripe.com. The synthetic data deliberately includes
 * the tenantId in each row so the audit script can detect cross-contamination.
 */
async function fetchCharges(state: typeof SpikeState.State) {
  // Deterministic synthetic data — seed derived from the FULL tenantId so two
  // distinct tenants always produce distinct totals. Sums every char's code
  // point; full UUID character set guarantees collision probability ~0.
  let seed = 0;
  for (let i = 0; i < state.tenantId.length; i += 1) {
    seed = (seed * 31 + state.tenantId.charCodeAt(i)) | 0;
  }
  const charges = Array.from({ length: 3 }, (_, i) => ({
    id: `ch_${state.tenantId.slice(0, 8)}_${i}`,
    // Cents — Math.abs because the rolling-hash can wrap into negative i32.
    amount: Math.abs(seed + i * 100),
    tenantId: state.tenantId,
  }));
  return { charges };
}

/**
 * "Summarize" — aggregates charges into a Card-shaped result. Note that it
 * NEVER reads tenantId from charges[].tenantId — it only reads from state.
 */
async function summarize(state: typeof SpikeState.State) {
  const totalCents = state.charges.reduce((s, c) => s + c.amount, 0);
  return {
    summary: {
      count: state.charges.length,
      totalCents,
      tenantId: state.tenantId,
    },
  };
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

export const spikeGraph = new StateGraph(SpikeState)
  .addNode('fetch', fetchCharges)
  .addNode('summarize', summarize)
  .addEdge(START, 'fetch')
  .addEdge('fetch', 'summarize')
  .addEdge('summarize', END);

// ---------------------------------------------------------------------------
// Per-tenant compilation — checkpointer bound to tenant DB at invoke time
// ---------------------------------------------------------------------------

/**
 * Compile the graph with a MongoDBSaver pointed at the tenant's per-tenant
 * database. This is the critical isolation point: the checkpointer cannot
 * write to a different tenant's DB because the dbName is fixed at compile.
 *
 * In Phase 1 this helper moves into a shared `compileFor()` that every
 * agent module uses.
 */
/**
 * Compile + invoke via the shared base helpers — same isolation primitive
 * used by every production agent. Caller passes a typed TenantId so we can't
 * be smuggled an arbitrary string.
 */
export async function invokeSpike(tenantId: TenantId, window = '7d') {
  const compiled = await compileForTenant(tenantId, spikeGraph);
  return invokeAgent({
    tenantId,
    agentId: makeAgentId('spike'),
    graph:   compiled,
    input:   { tenantId, window },
  });
}
