/**
 * Holded IngestionGraph — tiered, non-blocking, graph-backed.
 *
 * Phase 1 shape (Travis 2026-05-12 directive):
 *
 *   START
 *     → validate_embedding_policy  (pickEmbeddingModel(holded) === voyage-finance-2;
 *                                   fail-closed on mismatch — RAG must use the
 *                                   finance-tuned model for financial integrations)
 *     → authenticate               (sanity-check the API key)
 *     → fetch_aggregates           (most-recent 25 invoices + 25 purchases)
 *     → persist_aggregates         (Mongo transactions + parties + FalkorDB
 *                                   via persistFinanceTransactions, which
 *                                   writes both Mongo + graph)
 *     → mark_summary_ready         (status='summary_ready' → agent can chat)
 *     → fetch_remaining            (all-time, limit=100 each)
 *     → persist_remaining          (idempotent upsert via transactionId)
 *     → embed_transactions         (voyage-finance-2; writes embedding +
 *                                   embeddingModel + embeddedAt to each Mongo
 *                                   transaction row for RAG retrieval)
 *     → mark_complete              (status='complete')
 *     END
 *
 * Phase 2 (deferred): replace `fetch_remaining` with a true month-batch
 * loop that pulls one YYYY-MM at a time, stamps `lastIngestedMonth`
 * after each batch, and stops on first empty month. Requires the Holded
 * list endpoints to support both `starttmp` AND `endtmp` — the current
 * MCP wrapper exposes only `since`. Phase 2 adds the bounded query.
 *
 * Failure semantics:
 * - authenticate fails → ingestionStatus='failed', ingestionError set
 * - any fetch_* fails → graph terminates with failed status, partial
 *   data already persisted survives (Mongo upserts are idempotent)
 * - persist_* failures → same; on next ingestion job the upserts re-run
 *   harmlessly
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import {
  callToolForTenant,
} from '../../core/agents/mcp.js';
import { persistFinanceTransactions } from '../../core/canonical/persist-finance.js';
import type { CanonicalTransaction } from '../../core/canonical/finance.js';
import type { TenantId } from '../../core/types/branded.js';
import {
  markIngestionPending,
  markSummaryReady,
  markIngestionComplete,
  markIngestionFailed,
} from '../../core/integrations/ingestion-status.js';
import { HOLDED_MCP_SERVER_NAME } from './graph.js';
import {
  pickEmbeddingModel,
  assertFinancialEmbeddingModel,
  EMBEDDING_MODEL_FINANCE,
} from '../../core/embeddings/policy.js';
import { generateEmbeddingsBatch } from '../../core/embeddings.js';
import { getTenantDb } from '../../core/db/mongo.js';

const HOLDED_INTEGRATION_ID = 'holded';

/**
 * Render a CanonicalTransaction → text for embedding. Concise — voyage
 * is token-priced, and the LLM doesn't need every field to retrieve.
 * Includes everything a question-asker might phrase ("what did I bill
 * Bayer in March", "show recurring monthly retainers"). Currency in the
 * text so cross-currency queries don't mis-rank.
 */
export function txnEmbeddingText(t: CanonicalTransaction): string {
  const parts: string[] = [
    t.type === 'invoice' ? 'Invoice' : 'Bill',
    `${t.amount.toFixed(2)} ${t.currency}`,
    t.partyName ? `with ${t.partyName}` : '',
    t.reference ? `ref ${t.reference}` : '',
    t.description ?? '',
    `dated ${t.date.toISOString().slice(0, 10)}`,
  ];
  return parts.filter(Boolean).join(' — ');
}

// ─── Helpers (shared with the existing refresh graph) ──────────────────────

/** MCP responses are wrapped in `content[].text` — unwrap to the raw docs. */
function extractDocsFromMcpResult(raw: unknown): any[] {
  const r = raw as { content?: Array<{ type?: string; text?: string }> } | undefined;
  if (!r || !Array.isArray(r.content)) return [];
  for (const part of r.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      try {
        const parsed = JSON.parse(part.text);
        if (Array.isArray(parsed)) return parsed;
      } catch { /* not JSON — skip */ }
    }
  }
  return [];
}

/**
 * Project a raw Holded document to a CanonicalTransaction. Mirrors the
 * legacy `projectHoldedDocToCanonical` in graph.ts. Kept here so the
 * IngestionGraph is self-contained and we can deprecate the old refresh
 * graph once the ingestion pipeline is everyone's source of truth.
 */
export function projectHoldedDoc(
  raw: any,
  docType: 'invoice' | 'purchase',
): CanonicalTransaction | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.documentId ?? '');
  if (!id) return null;
  const dateUnix = Number(raw.date ?? raw.docDate ?? 0);
  if (!Number.isFinite(dateUnix) || dateUnix <= 0) return null;
  const date = new Date(dateUnix * 1000);
  // Store the amount in the natural currency unit, EXACTLY as Holded
  // returned it (Travis 2026-05-12: "why are you messing with numbers?!
  // just get from Holded into the database"). The earlier cents-pad
  // introduced a unit boundary that bit us when the MCP read path didn't
  // reverse it. Round to 2 dp to neutralise float drift (4166.6699 →
  // 4166.67) without changing scale.
  const amount = Math.round(Math.abs(Number(raw.total ?? raw.multipledueDate?.amount ?? 0)) * 100) / 100;
  if (amount === 0) return null; // skip zero-amount placeholder docs
  const partyId   = typeof raw.contact     === 'string' ? raw.contact     : null;
  const partyName = typeof raw.contactName === 'string' ? raw.contactName : null;
  const txnType: CanonicalTransaction['type'] = docType === 'invoice' ? 'invoice' : 'bill';
  return {
    transactionId:   `holded:${docType}:${id}`,
    source:          'holded',
    type:            txnType,
    date,
    postingDate:     null,
    period:          null,
    amount,
    debit:           docType === 'invoice' ? 0      : amount,
    credit:          docType === 'invoice' ? amount : 0,
    currency:        String(raw.currency ?? 'EUR').toUpperCase(),
    accountId:       docType === 'invoice' ? 'holded:revenue' : 'holded:expenses',
    accountName:     docType === 'invoice' ? 'Revenue (Holded)' : 'Expenses (Holded)',
    accountCode:     null,
    offsetAccountId: null,
    reference:       typeof raw.docNumber === 'string' ? raw.docNumber : null,
    description:     typeof raw.notes     === 'string' ? raw.notes     : null,
    memo:            null,
    partyId,
    partyName,
    partyType:       docType === 'invoice' ? 'customer' : 'vendor',
  };
}

// ─── State ─────────────────────────────────────────────────────────────────

const IngestionState = Annotation.Root({
  tenantId:        Annotation<TenantId>,
  // Embedding-policy carry-through. Resolved by validate_embedding_policy
  // (first node); read by embed_transactions. Lives on state so the
  // policy is auditable in graph traces, and so a future
  // re-embed-everything node can read which model it must reproduce.
  embeddingModel:  Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  // Outputs of fetch nodes
  aggregateDocs:   Annotation<{ invoices: any[]; purchases: any[] } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
  remainingDocs:   Annotation<{ invoices: any[]; purchases: any[] } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
  canonicalAggregates: Annotation<CanonicalTransaction[]>({
    default: () => [],
    reducer: (_, v) => v,
  }),
  canonicalRemaining:  Annotation<CanonicalTransaction[]>({
    default: () => [],
    reducer: (_, v) => v,
  }),
  // Terminal markers
  failed:          Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  failureReason:   Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});

type State = typeof IngestionState.State;

// ─── Nodes ─────────────────────────────────────────────────────────────────

/**
 * Travis 2026-05-12 directive: every financial integration must use
 * voyage-finance-2 for RAG. This node resolves the model from policy
 * (catalog category → model) and hard-asserts it matches the financial
 * model. Wrong model = fail-closed before we burn API tokens on the
 * wrong representation.
 *
 * Lives at the front of the graph (before authenticate) so a future
 * ops change that misroutes the model surfaces here with a clear
 * `ingestionStatus: failed` + reason, not as a quietly bad index.
 */
async function validateEmbeddingPolicyNode(s: State): Promise<Partial<State>> {
  try {
    const model = pickEmbeddingModel(HOLDED_INTEGRATION_ID);
    assertFinancialEmbeddingModel(HOLDED_INTEGRATION_ID, model);
    console.log(`[holded-ingest] embedding policy OK — model='${model}'`);
    return { embeddingModel: model };
  } catch (err: any) {
    return { failed: true, failureReason: `embedding_policy: ${err?.message ?? err}` };
  }
}

async function authenticateNode(s: State): Promise<Partial<State>> {
  // Quick auth sanity — list_invoices with limit=1. If the API key is
  // bad we get a 401 here and stop the graph before flooding logs with
  // failures in fetch_aggregates / fetch_remaining.
  try {
    await callToolForTenant(s.tenantId, HOLDED_MCP_SERVER_NAME, 'list_invoices', { limit: 1 });
    return {};
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    return { failed: true, failureReason: `auth: ${msg}` };
  }
}

async function fetchAggregatesNode(s: State): Promise<Partial<State>> {
  // Most-recent 25 invoices + 25 purchases. 90-day window is generous
  // enough to capture recent activity for most users; for users with
  // sparse data the fetch_remaining stage catches everything else.
  const since = Math.floor(Date.now() / 1000) - 90 * 86400;
  try {
    const [invRaw, purRaw] = await Promise.all([
      callToolForTenant(s.tenantId, HOLDED_MCP_SERVER_NAME, 'list_invoices',  { limit: 25, since }),
      callToolForTenant(s.tenantId, HOLDED_MCP_SERVER_NAME, 'list_purchases', { limit: 25, since }),
    ]);
    const invoices  = extractDocsFromMcpResult(invRaw);
    const purchases = extractDocsFromMcpResult(purRaw);
    return {
      aggregateDocs: { invoices, purchases },
      canonicalAggregates: [
        ...invoices.map((r) => projectHoldedDoc(r, 'invoice')).filter((c): c is CanonicalTransaction => c !== null),
        ...purchases.map((r) => projectHoldedDoc(r, 'purchase')).filter((c): c is CanonicalTransaction => c !== null),
      ],
    };
  } catch (err: any) {
    return { failed: true, failureReason: `fetch_aggregates: ${err?.message ?? err}` };
  }
}

async function persistAggregatesNode(s: State): Promise<Partial<State>> {
  if (s.canonicalAggregates.length === 0) return {};
  try {
    const r = await persistFinanceTransactions({
      tenantId:     s.tenantId,
      transactions: s.canonicalAggregates,
    });
    console.log(`[holded-ingest] aggregates persisted: ${r.transactionsWritten} txns, ${r.partiesUpserted} parties, ${r.edgesWritten} edges`);
    return {};
  } catch (err: any) {
    return { failed: true, failureReason: `persist_aggregates: ${err?.message ?? err}` };
  }
}

async function markSummaryReadyNode(s: State): Promise<Partial<State>> {
  await markSummaryReady(s.tenantId, 'holded');
  console.log(`[holded-ingest] tenant=${s.tenantId} summary_ready (${s.canonicalAggregates.length} txns)`);
  return {};
}

async function fetchRemainingNode(s: State): Promise<Partial<State>> {
  // All-time pull, no `since`. limit=100 is the MCP cap. For Travis's
  // current Holded volume (~50 invoices, ~80 purchases) this is one
  // batch each. Phase 2 will replace this with a month-by-month loop
  // that can paginate larger accounts.
  try {
    const [invRaw, purRaw] = await Promise.all([
      callToolForTenant(s.tenantId, HOLDED_MCP_SERVER_NAME, 'list_invoices',  { limit: 100 }),
      callToolForTenant(s.tenantId, HOLDED_MCP_SERVER_NAME, 'list_purchases', { limit: 100 }),
    ]);
    const invoices  = extractDocsFromMcpResult(invRaw);
    const purchases = extractDocsFromMcpResult(purRaw);
    // De-duplicate against what aggregates already persisted by relying
    // on the transactionId upsert key — persist_remaining just calls
    // persistFinanceTransactions which uses transactionId as the dedup
    // anchor.
    return {
      remainingDocs: { invoices, purchases },
      canonicalRemaining: [
        ...invoices.map((r) => projectHoldedDoc(r, 'invoice')).filter((c): c is CanonicalTransaction => c !== null),
        ...purchases.map((r) => projectHoldedDoc(r, 'purchase')).filter((c): c is CanonicalTransaction => c !== null),
      ],
    };
  } catch (err: any) {
    return { failed: true, failureReason: `fetch_remaining: ${err?.message ?? err}` };
  }
}

async function persistRemainingNode(s: State): Promise<Partial<State>> {
  if (s.canonicalRemaining.length === 0) return {};
  try {
    const r = await persistFinanceTransactions({
      tenantId:     s.tenantId,
      transactions: s.canonicalRemaining,
    });
    console.log(`[holded-ingest] remaining persisted: ${r.transactionsWritten} txns, ${r.partiesUpserted} parties, ${r.edgesWritten} edges`);
    return {};
  } catch (err: any) {
    return { failed: true, failureReason: `persist_remaining: ${err?.message ?? err}` };
  }
}

/**
 * Embed every transaction we just wrote and stamp the vector + the
 * model that produced it onto the Mongo row. RAG retrieval reads
 * `embedding` from this collection.
 *
 * Runs AFTER persist_remaining (so both aggregate + remaining rows
 * exist in Mongo by transactionId), and reads the union of canonical
 * transactions from state.
 *
 * Storage shape per row:
 *   embedding      number[]   1024-dim voyage-finance-2 vector
 *   embeddingModel string     'voyage-finance-2' — recorded so a future
 *                             schema migration knows which corpus was
 *                             written with which model, and so query
 *                             paths can refuse to mix.
 *   embeddedAt     Date       audit field
 */
async function embedTransactionsNode(s: State): Promise<Partial<State>> {
  const all = [...s.canonicalAggregates, ...s.canonicalRemaining];
  if (all.length === 0) return {};
  if (!s.embeddingModel) {
    return { failed: true, failureReason: 'embed_transactions: embeddingModel missing from state' };
  }
  try {
    const texts = all.map(txnEmbeddingText);
    const vecs  = await generateEmbeddingsBatch(texts, { model: s.embeddingModel });
    if (vecs.length !== all.length) {
      throw new Error(`embedding count mismatch: got ${vecs.length}, expected ${all.length}`);
    }
    const db  = await getTenantDb(s.tenantId);
    const now = new Date();
    await db.collection('transactions').bulkWrite(
      all.map((t, i) => ({
        updateOne: {
          filter: { transactionId: t.transactionId },
          update: {
            $set: {
              embedding:      vecs[i],
              embeddingModel: s.embeddingModel,
              embeddedAt:     now,
            },
          },
        },
      })),
      { ordered: false },
    );
    console.log(`[holded-ingest] embedded ${all.length} txns with ${s.embeddingModel}`);
    return {};
  } catch (err: any) {
    return { failed: true, failureReason: `embed_transactions: ${err?.message ?? err}` };
  }
}

async function markCompleteNode(s: State): Promise<Partial<State>> {
  const lastMonth = new Date().toISOString().slice(0, 7);
  await markIngestionComplete(s.tenantId, 'holded', lastMonth);
  console.log(`[holded-ingest] tenant=${s.tenantId} complete (total ${s.canonicalAggregates.length + s.canonicalRemaining.length} txns)`);
  return {};
}

async function markFailedNode(s: State): Promise<Partial<State>> {
  await markIngestionFailed(s.tenantId, 'holded', s.failureReason || 'unknown ingestion failure');
  console.error(`[holded-ingest] tenant=${s.tenantId} FAILED: ${s.failureReason}`);
  return {};
}

// ─── Graph wiring ──────────────────────────────────────────────────────────

const stopIfFailed = (next: string) => (s: State) => (s.failed ? 'mark_failed' : next);

export function buildGraph() {
  return new StateGraph(IngestionState)
    .addNode('validate_embedding_policy', validateEmbeddingPolicyNode)
    .addNode('authenticate',              authenticateNode)
    .addNode('fetch_aggregates',          fetchAggregatesNode)
    .addNode('persist_aggregates',        persistAggregatesNode)
    .addNode('mark_summary_ready',        markSummaryReadyNode)
    .addNode('fetch_remaining',           fetchRemainingNode)
    .addNode('persist_remaining',         persistRemainingNode)
    .addNode('embed_transactions',        embedTransactionsNode)
    .addNode('mark_complete',             markCompleteNode)
    .addNode('mark_failed',               markFailedNode)
    .addEdge(START, 'validate_embedding_policy')
    .addConditionalEdges('validate_embedding_policy', stopIfFailed('authenticate'),       ['authenticate',         'mark_failed'])
    .addConditionalEdges('authenticate',              stopIfFailed('fetch_aggregates'),   ['fetch_aggregates',     'mark_failed'])
    .addConditionalEdges('fetch_aggregates',          stopIfFailed('persist_aggregates'), ['persist_aggregates',   'mark_failed'])
    .addConditionalEdges('persist_aggregates',        stopIfFailed('mark_summary_ready'), ['mark_summary_ready',   'mark_failed'])
    .addEdge('mark_summary_ready', 'fetch_remaining')
    .addConditionalEdges('fetch_remaining',           stopIfFailed('persist_remaining'),  ['persist_remaining',    'mark_failed'])
    .addConditionalEdges('persist_remaining',         stopIfFailed('embed_transactions'), ['embed_transactions',   'mark_failed'])
    .addConditionalEdges('embed_transactions',        stopIfFailed('mark_complete'),      ['mark_complete',        'mark_failed'])
    .addEdge('mark_complete', END)
    .addEdge('mark_failed',   END);
}

let compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

/**
 * Kick off the IngestionGraph for a tenant. Called from:
 *   - holdedExtractor.register() right after the integration is connected
 *   - manual re-trigger (admin endpoint, future)
 *
 * Marks status='pending' before starting and lets the graph nodes
 * advance it through summary_ready → complete / failed.
 */
export async function runHoldedIngestion(tenantId: TenantId): Promise<void> {
  if (!compiled) compiled = buildGraph().compile();
  await markIngestionPending(tenantId, 'holded');
  await compiled.invoke({ tenantId } as State);
}
