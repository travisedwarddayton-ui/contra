/**
 * EmailDAGGraph — Phase α (Travis 2026-05-12 directive).
 *
 * Per-thread ingestion + intent-extraction state machine. Reads the
 * Mongo `emails` collection for one thread, extracts soft-node intent
 * (commitments / questions / action items) via Claude with tool-use,
 * persists nodes + edges to Mongo + FalkorDB, and returns a structured
 * result the caller can audit.
 *
 *   START
 *     → fetch_thread          (pull all CanonicalEmails for this threadId)
 *     → build_thread_node     (compute participants/lastActivity/etc.)
 *     → extract_intent        (one Claude call with tool-use schema,
 *                              verbatim-quote validated)
 *     → persist               (Mongo + FalkorDB: nodes + edges + closures)
 *   END / mark_failed
 *
 * Both fail modes return a typed result so callers (workers, ad-hoc
 * triggers) can audit without exception handling. Idempotent — the
 * deriveCommitmentId / deriveQuestionId helpers make repeat runs over
 * the same thread land on the same node IDs.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { getTenantDb } from '../../core/db/mongo.js';
import type { TenantId } from '../../core/types/branded.js';
import type { CanonicalEmail } from '../../core/canonical/email.js';
import type {
  CanonicalThread,
  ThreadIntentExtraction,
} from '../../core/canonical/email-intent.js';
import { extractThreadIntent } from './intent-extract.js';
import { persistEmailIntent } from '../../core/canonical/persist-email-intent.js';

export type EmailDAGOutcome =
  | 'extracted'
  | 'empty_thread'         // no messages found for the threadId
  | 'extraction_failed'    // Claude call threw / model didn't tool-call
  | 'persist_failed';

export interface EmailDAGResult {
  outcome:             EmailDAGOutcome;
  threadId:            string;
  messageCount:        number;
  commitmentsWritten:  number;
  questionsWritten:    number;
  actionsWritten:      number;
  closuresApplied:     number;
  reason?:             string;
}

const State = Annotation.Root({
  tenantId:      Annotation<TenantId>,
  threadId:      Annotation<string>,
  myAddresses:   Annotation<string[]>({ default: () => [], reducer: (_, v) => v }),
  // Loaded by fetch_thread
  thread:        Annotation<CanonicalEmail[]>({ default: () => [], reducer: (_, v) => v }),
  threadNode:    Annotation<CanonicalThread | null>({ default: () => null, reducer: (_, v) => v }),
  // Filled by extract_intent
  intent:        Annotation<ThreadIntentExtraction | null>({ default: () => null, reducer: (_, v) => v }),
  // Filled by persist
  persisted:     Annotation<{ commitments: number; questions: number; actions: number; closures: number } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
  // Terminal markers
  failed:        Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  outcome:       Annotation<EmailDAGOutcome>({ default: () => 'extracted', reducer: (_, v) => v }),
  reason:        Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});

type S = typeof State.State;

// ── Nodes ──────────────────────────────────────────────────────────────────

async function fetchThreadNode(s: S): Promise<Partial<S>> {
  const db = await getTenantDb(s.tenantId);
  const docs = await db.collection('emails')
    .find({ threadId: s.threadId })
    .sort({ receivedAt: 1 })
    .toArray() as unknown as CanonicalEmail[];
  if (docs.length === 0) {
    return { failed: true, outcome: 'empty_thread', reason: `no messages found for threadId=${s.threadId}` };
  }
  // Mongo doesn't restore Date instances when read via the generic
  // driver shape — coerce so downstream code can call .toISOString().
  for (const d of docs) {
    if (typeof d.receivedAt === 'string') d.receivedAt = new Date(d.receivedAt as unknown as string);
    if (d.sentAt && typeof d.sentAt === 'string') d.sentAt = new Date(d.sentAt as unknown as string);
  }
  return { thread: docs };
}

async function buildThreadNodeNode(s: S): Promise<Partial<S>> {
  const docs = s.thread;
  const participantsSet = new Set<string>();
  for (const m of docs) {
    if (m.fromAddress) participantsSet.add(m.fromAddress.toLowerCase());
    for (const a of m.toAddresses ?? []) if (a) participantsSet.add(a.toLowerCase());
    for (const a of m.ccAddresses ?? []) if (a) participantsSet.add(a.toLowerCase());
  }
  const sorted = [...docs].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  const node: CanonicalThread = {
    threadId:       s.threadId,
    firstSeenAt:    sorted[0].receivedAt,
    lastActivityAt: sorted[sorted.length - 1].receivedAt,
    messageCount:   docs.length,
    participants:   Array.from(participantsSet),
    subject:        sorted[sorted.length - 1].subject,
    source:         sorted[0].source,
    topicId:        null,
  };
  return { threadNode: node };
}

async function extractIntentNode(s: S): Promise<Partial<S>> {
  try {
    const intent = await extractThreadIntent({ thread: s.thread, myAddresses: s.myAddresses });
    return { intent };
  } catch (err: any) {
    return { failed: true, outcome: 'extraction_failed', reason: `extract: ${err?.message ?? err}` };
  }
}

async function persistNode(s: S): Promise<Partial<S>> {
  if (!s.intent || !s.threadNode) {
    return { failed: true, outcome: 'persist_failed', reason: 'missing intent or threadNode' };
  }
  try {
    const receivedAtByMessageId = new Map(s.thread.map(m => [m.messageId, m.receivedAt]));
    const r = await persistEmailIntent({
      tenantId:               s.tenantId,
      thread:                 s.threadNode,
      intent:                 s.intent,
      receivedAtByMessageId,
    });
    return {
      persisted: {
        commitments: r.commitmentsWritten,
        questions:   r.questionsWritten,
        actions:     r.actionsWritten,
        closures:    r.closuresApplied,
      },
    };
  } catch (err: any) {
    return { failed: true, outcome: 'persist_failed', reason: `persist: ${err?.message ?? err}` };
  }
}

async function markFailedNode(_s: S): Promise<Partial<S>> { return {}; }

const stopIfFailed = (next: string) => (s: S) => (s.failed ? 'mark_failed' : next);

export function buildEmailDAGGraph() {
  return new StateGraph(State)
    .addNode('fetch_thread',      fetchThreadNode)
    .addNode('build_thread_node', buildThreadNodeNode)
    .addNode('extract_intent',    extractIntentNode)
    .addNode('persist',           persistNode)
    .addNode('mark_failed',       markFailedNode)
    .addEdge(START, 'fetch_thread')
    .addConditionalEdges('fetch_thread',      stopIfFailed('build_thread_node'), ['build_thread_node', 'mark_failed'])
    .addEdge('build_thread_node', 'extract_intent')
    .addConditionalEdges('extract_intent',    stopIfFailed('persist'),           ['persist',           'mark_failed'])
    .addConditionalEdges('persist',           stopIfFailed(END),                 [END,                 'mark_failed'])
    .addEdge('mark_failed', END);
}

let compiled: ReturnType<ReturnType<typeof buildEmailDAGGraph>['compile']> | null = null;

/**
 * Run the EmailDAGGraph for one thread. Idempotent — re-running over
 * the same thread upserts nodes and reapplies closures without
 * creating duplicates.
 */
export async function runEmailDAGForThread(opts: {
  tenantId:    TenantId;
  threadId:    string;
  myAddresses: string[];
}): Promise<EmailDAGResult> {
  if (!compiled) compiled = buildEmailDAGGraph().compile();
  const result = await compiled.invoke({
    tenantId:    opts.tenantId,
    threadId:    opts.threadId,
    myAddresses: opts.myAddresses.map(a => a.toLowerCase()),
  } as S) as S;
  if (result.failed) {
    return {
      outcome:            result.outcome,
      threadId:           opts.threadId,
      messageCount:       result.thread?.length ?? 0,
      commitmentsWritten: 0,
      questionsWritten:   0,
      actionsWritten:     0,
      closuresApplied:    0,
      reason:             result.reason,
    };
  }
  return {
    outcome:            'extracted',
    threadId:           opts.threadId,
    messageCount:       result.thread.length,
    commitmentsWritten: result.persisted?.commitments ?? 0,
    questionsWritten:   result.persisted?.questions   ?? 0,
    actionsWritten:     result.persisted?.actions     ?? 0,
    closuresApplied:    result.persisted?.closures    ?? 0,
  };
}
