/**
 * gmail-agent ingestion graph — Composio-managed Gmail → Contra email pipeline.
 *
 * Fired on connection (and on scheduled refresh). One graph handles both the
 * Composio connection state and ingestion:
 *
 *   ensure_connection ─not connected→ (return sign-in link, END)
 *           │ connected
 *           ▼
 *   mark_pending → fetch → canonicalize → dedup → embed → persist → mark_complete
 *           └─────────────────── any failure ──────────────────→ mark_failed
 *
 * Idempotent: dedups by messageId and persists via upsert/MERGE (persistEmails),
 * so re-runs never duplicate. Per-tenant isolated + checkpointed through
 * `compileFor` (MongoDBSaver scoped to the tenant DB). Reuses the existing
 * canonical email pipeline — no reinvention.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { compileFor, invokeAgent, makeAgentId, type TenantId } from '../../core/agents/base.js';
import { getTenantDb } from '../../core/db/mongo.js';
import { persistCanonicalEmails } from '../../core/canonical/persist-emails.js';
import { embedEmailsBatch } from '../../core/email/embed-email.js';
import {
  markIngestionPending, markIngestionComplete, markIngestionFailed,
} from '../../core/integrations/ingestion-status.js';
import type { CanonicalEmail } from '../../core/canonical/email.js';
import * as composio from './composio.js';
import { mapMessages } from './canonicalize.js';

export const GMAIL_AGENT_ID = makeAgentId('gmail-agent');
export const GMAIL_INTEGRATION_ID = 'gmail';

const GmailState = Annotation.Root({
  tenantId:      Annotation<TenantId>,
  userId:        Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  maxResults:    Annotation<number>({ default: () => 25, reducer: (_, v) => v }),
  query:         Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  emails:        Annotation<CanonicalEmail[]>({ default: () => [], reducer: (_, v) => v }),
  newEmails:     Annotation<CanonicalEmail[]>({ default: () => [], reducer: (_, v) => v }),
  fetched:       Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  embedded:      Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  persisted:     Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  needsConnect:  Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  connectUrl:    Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  failed:        Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  failureReason: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});
type State = typeof GmailState.State;

const fail = (reason: string): Partial<State> => ({ failed: true, failureReason: reason });

// ── nodes ─────────────────────────────────────────────────────────────────
async function ensureConnection(s: State): Promise<Partial<State>> {
  if (!composio.GMAIL_CONFIGURED()) return fail('composio not configured (COMPOSIO_API_KEY / COMPOSIO_GMAIL_AUTH_CONFIG)');
  try {
    const conn = await composio.connectionStatus(s.userId);
    if (conn.connected) return {};
    const url = await composio.connectLink(s.userId);
    return { needsConnect: true, connectUrl: url };   // soft stop — UI sends user to sign in
  } catch (e: any) { return fail(`ensure_connection: ${e?.message ?? e}`); }
}

async function markPending(s: State): Promise<Partial<State>> {
  await markIngestionPending(s.tenantId, GMAIL_INTEGRATION_ID);
  return {};
}

async function fetchMessages(s: State): Promise<Partial<State>> {
  try {
    const all: composio.RawGmailMessage[] = [];
    let pageToken: string | undefined;
    while (all.length < s.maxResults) {
      const page = await composio.fetchRawMessages(s.userId, {
        maxResults: Math.min(50, s.maxResults - all.length),
        pageToken, query: s.query || undefined,
      });
      all.push(...page.messages);
      if (!page.nextPageToken || page.messages.length === 0) break;
      pageToken = page.nextPageToken;
    }
    return { emails: mapMessages(all, `gmail:${s.userId}`), fetched: all.length };
  } catch (e: any) { return fail(`fetch: ${e?.message ?? e}`); }
}

async function dedup(s: State): Promise<Partial<State>> {
  try {
    const ids = s.emails.map((e) => e.messageId);
    if (ids.length === 0) return { newEmails: [] };
    const db = await getTenantDb(s.tenantId);
    const existing = await db.collection('emails')
      .find({ messageId: { $in: ids } }, { projection: { messageId: 1 } }).toArray();
    const have = new Set(existing.map((r: any) => r.messageId));
    return { newEmails: s.emails.filter((e) => !have.has(e.messageId)) };
  } catch (e: any) { return fail(`dedup: ${e?.message ?? e}`); }
}

async function embed(s: State): Promise<Partial<State>> {
  if (s.newEmails.length === 0) return { embedded: 0 };
  try {
    const vecs = await embedEmailsBatch(s.newEmails);
    s.newEmails.forEach((e, i) => { e.embedding = vecs[i] ?? null; });
    return { embedded: vecs.filter(Boolean).length };
  } catch {
    // Embedding is best-effort (e.g. VOYAGE_API_KEY absent). Persist text now,
    // backfill vectors later — never block ingestion on the embedder.
    return { embedded: 0 };
  }
}

async function persist(s: State): Promise<Partial<State>> {
  if (s.newEmails.length === 0) return { persisted: 0 };
  try {
    await persistCanonicalEmails({ tenantId: s.tenantId, emails: s.newEmails });
    return { persisted: s.newEmails.length };
  } catch (e: any) { return fail(`persist: ${e?.message ?? e}`); }
}

async function markComplete(s: State): Promise<Partial<State>> {
  const latest = s.newEmails.reduce<Date | null>((a, e) => (!a || e.receivedAt > a ? e.receivedAt : a), null);
  const month = latest ? `${latest.getUTCFullYear()}-${String(latest.getUTCMonth() + 1).padStart(2, '0')}` : null;
  await markIngestionComplete(s.tenantId, GMAIL_INTEGRATION_ID, month);
  return {};
}

async function markFailed(s: State): Promise<Partial<State>> {
  await markIngestionFailed(s.tenantId, GMAIL_INTEGRATION_ID, s.failureReason || 'unknown');
  return {};
}

// ── wiring ──────────────────────────────────────────────────────────────────
const afterEnsure = (s: State) => s.failed ? 'mark_failed' : s.needsConnect ? END : 'mark_pending';
const stopIfFailed = (next: string) => (s: State) => (s.failed ? 'mark_failed' : next);

/** Compiled standalone graph (tests / one-off runs without a tenant checkpointer). */
export function buildGmailIngestionGraph() {
  return buildGmailIngestionGraphRaw().compile();
}

export interface GmailIngestionResult {
  ok: boolean;
  needsConnect: boolean;
  connectUrl: string;
  fetched: number;
  persisted: number;
  embedded: number;
  failureReason: string;
}

/** Fire the Gmail ingestion graph for a tenant (per-tenant checkpointed). */
export async function invokeGmailIngestion(
  tenantId: TenantId,
  opts: { maxResults?: number; query?: string } = {},
): Promise<GmailIngestionResult> {
  const graph = await compileFor(tenantId, buildGmailIngestionGraphRaw());
  const { result } = await invokeAgent({
    tenantId,
    agentId: GMAIL_AGENT_ID,
    graph,
    input: { tenantId, userId: String(tenantId), maxResults: opts.maxResults ?? 25, query: opts.query ?? '' },
  });
  const s = result as State;
  return {
    ok: !s.failed && !s.needsConnect,
    needsConnect: Boolean(s.needsConnect),
    connectUrl: s.connectUrl ?? '',
    fetched: s.fetched ?? 0,
    persisted: s.persisted ?? 0,
    embedded: s.embedded ?? 0,
    failureReason: s.failureReason ?? '',
  };
}

// compileFor expects an *uncompiled* StateGraph; expose the builder without .compile()
function buildGmailIngestionGraphRaw() {
  return new StateGraph(GmailState)
    .addNode('ensure_connection', ensureConnection)
    .addNode('mark_pending',      markPending)
    .addNode('fetch',             fetchMessages)
    .addNode('canonicalize',      async (_s: State) => ({}))
    .addNode('dedup',             dedup)
    .addNode('embed',             embed)
    .addNode('persist',           persist)
    .addNode('mark_complete',     markComplete)
    .addNode('mark_failed',       markFailed)
    .addEdge(START, 'ensure_connection')
    .addConditionalEdges('ensure_connection', afterEnsure, ['mark_pending', 'mark_failed', END])
    .addEdge('mark_pending', 'fetch')
    .addConditionalEdges('fetch',   stopIfFailed('canonicalize'), ['canonicalize', 'mark_failed'])
    .addEdge('canonicalize', 'dedup')
    .addConditionalEdges('dedup',   stopIfFailed('embed'),    ['embed', 'mark_failed'])
    .addEdge('embed', 'persist')
    .addConditionalEdges('persist', stopIfFailed('mark_complete'), ['mark_complete', 'mark_failed'])
    .addEdge('mark_complete', END)
    .addEdge('mark_failed', END);
}
