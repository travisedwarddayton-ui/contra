/**
 * spain-tax bridge graph — connects Contra's Holded workflow to the
 * spain-tax (Spain-autónomo) database + optimisation engine.
 *
 * Triggered when a tenant has Holded connected and runs a tax optimisation:
 *
 *   check_backend → load_transactions → provision_tenant → map_facts
 *      → ingest_facts → run_optimise → persist_plan → (complete)
 *                           └─ any failure ─────────────────→ mark_failed
 *
 * Contra owns the system-of-record (Holded → canonical transactions in Mongo);
 * spain-tax owns the law corpus + :Lever Δ-quota optimisation. This graph is the
 * seam: it maps canonical transactions → :TaxpayerFact, pushes them per-tenant,
 * and returns the ranked write-off plan for Contra to render.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { getTenantDb } from '../../core/db/mongo.js';
import type { TenantId } from '../../core/types/branded.js';
import type { CanonicalTransaction } from '../../core/canonical/finance.js';
import * as spainTax from './client.js';
import { mapHoldedTransactions, type TaxpayerFactDict } from './map-holded.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const SpainTaxState = Annotation.Root({
  tenantId:       Annotation<TenantId>,
  taxpayerId:     Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  periodYear:     Annotation<number>({ default: () => new Date().getUTCFullYear() - 1, reducer: (_, v) => v }),
  ccaa:           Annotation<string>({ default: () => process.env.SPAIN_TAX_DEFAULT_CCAA ?? 'CAT', reducer: (_, v) => v }),
  transactions:   Annotation<CanonicalTransaction[]>({ default: () => [], reducer: (_, v) => v }),
  facts:          Annotation<TaxpayerFactDict[]>({ default: () => [], reducer: (_, v) => v }),
  ingestResult:   Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  plan:           Annotation<spainTax.OptimiseResult | null>({ default: () => null, reducer: (_, v) => v }),
  failed:         Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  failureReason:  Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});
type State = typeof SpainTaxState.State;

const fail = (reason: string): Partial<State> => ({ failed: true, failureReason: reason });

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------
async function checkBackendNode(s: State): Promise<Partial<State>> {
  const up = await spainTax.health();
  if (!up) return fail(`spain-tax backend unreachable at ${spainTax.SPAIN_TAX_BASE_URL}`);
  return { taxpayerId: s.taxpayerId || String(s.tenantId) };
}

async function loadTransactionsNode(s: State): Promise<Partial<State>> {
  try {
    const db = await getTenantDb(s.tenantId);
    const rows = (await db
      .collection('transactions')
      .find({ source: 'holded' })
      .toArray()) as unknown as CanonicalTransaction[];
    if (rows.length === 0) return fail('no Holded transactions found for tenant — run Holded ingestion first');
    return { transactions: rows };
  } catch (e: any) {
    return fail(`load_transactions: ${e?.message ?? e}`);
  }
}

async function provisionTenantNode(s: State): Promise<Partial<State>> {
  try {
    await spainTax.provisionTenant({
      taxpayer_id: s.taxpayerId,
      display_name: String(s.tenantId),
      fiscal_residence_ccaa: s.ccaa,
      entity_type: 'autonomo',
      regimen_irpf: 'estim_directa',
      regimen_iva: 'general',
    });
    return {};
  } catch (e: any) {
    return fail(`provision_tenant: ${e?.message ?? e}`);
  }
}

async function mapFactsNode(s: State): Promise<Partial<State>> {
  const facts = mapHoldedTransactions(s.transactions).map((f) => ({ ...f, period_year: s.periodYear || f.period_year }));
  if (facts.length === 0) return fail('map_facts: 0 mappable transactions');
  return { facts };
}

async function ingestFactsNode(s: State): Promise<Partial<State>> {
  try {
    const result = await spainTax.ingestFacts(s.taxpayerId, s.facts);
    return { ingestResult: result };
  } catch (e: any) {
    return fail(`ingest_facts: ${e?.message ?? e}`);
  }
}

async function runOptimiseNode(s: State): Promise<Partial<State>> {
  try {
    const plan = await spainTax.optimise(s.taxpayerId, { period_year: s.periodYear, audience: 'autonomo' });
    return { plan };
  } catch (e: any) {
    return fail(`run_optimise: ${e?.message ?? e}`);
  }
}

async function persistPlanNode(s: State): Promise<Partial<State>> {
  try {
    const db = await getTenantDb(s.tenantId);
    await db.collection('spain_tax_plans').updateOne(
      { taxpayerId: s.taxpayerId, periodYear: s.periodYear },
      {
        $set: {
          taxpayerId: s.taxpayerId,
          periodYear: s.periodYear,
          factsIngested: s.facts.length,
          ingestResult: s.ingestResult,
          plan: s.plan,
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
  } catch {
    /* persistence is best-effort; the plan is still returned in state */
  }
  return {};
}

async function markFailedNode(s: State): Promise<Partial<State>> {
  return { failed: true };
}

// Conditional router: continue unless a node flagged failure.
const stopIfFailed = (next: string) => (s: State) => (s.failed ? 'mark_failed' : next);

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------
export function buildGraph() {
  return new StateGraph(SpainTaxState)
    .addNode('check_backend',      checkBackendNode)
    .addNode('load_transactions',  loadTransactionsNode)
    .addNode('provision_tenant',   provisionTenantNode)
    .addNode('map_facts',          mapFactsNode)
    .addNode('ingest_facts',       ingestFactsNode)
    .addNode('run_optimise',       runOptimiseNode)
    .addNode('persist_plan',       persistPlanNode)
    .addNode('mark_failed',        markFailedNode)
    .addEdge(START, 'check_backend')
    .addConditionalEdges('check_backend',     stopIfFailed('load_transactions'), ['load_transactions', 'mark_failed'])
    .addConditionalEdges('load_transactions', stopIfFailed('provision_tenant'),  ['provision_tenant',  'mark_failed'])
    .addConditionalEdges('provision_tenant',  stopIfFailed('map_facts'),         ['map_facts',         'mark_failed'])
    .addConditionalEdges('map_facts',         stopIfFailed('ingest_facts'),      ['ingest_facts',      'mark_failed'])
    .addConditionalEdges('ingest_facts',      stopIfFailed('run_optimise'),      ['run_optimise',      'mark_failed'])
    .addConditionalEdges('run_optimise',      stopIfFailed('persist_plan'),      ['persist_plan',      'mark_failed'])
    .addEdge('persist_plan', END)
    .addEdge('mark_failed',  END)
    .compile();
}

export interface RunOptimiseOpts {
  tenantId: TenantId;
  taxpayerId?: string;
  periodYear?: number;
  ccaa?: string;
}

/** Run the Holded → spain-tax optimisation for a tenant. */
export async function runSpainTaxOptimisation(opts: RunOptimiseOpts) {
  const graph = buildGraph();
  const final = await graph.invoke({
    tenantId: opts.tenantId,
    taxpayerId: opts.taxpayerId ?? String(opts.tenantId),
    ...(opts.periodYear ? { periodYear: opts.periodYear } : {}),
    ...(opts.ccaa ? { ccaa: opts.ccaa } : {}),
  });
  return {
    ok: !final.failed,
    failureReason: final.failureReason,
    factsIngested: final.facts.length,
    plan: final.plan,
  };
}
