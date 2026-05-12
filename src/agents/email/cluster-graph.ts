/**
 * EmailClusterGraph — Phase β.
 *
 * Per-tenant batch state machine that maintains the cluster +
 * relationship layer over the email DAG. Runs after gmail-agent's
 * refresh has persisted new emails + α has extracted intent; this
 * graph reads :Thread + emails and emits :Topic / :Project /
 * :Relationship.
 *
 *   START
 *     → load_threads          (recent :Thread docs + newest body snippet)
 *     → cluster_topics        (embed + greedy cosine + n-gram naming)
 *     → compute_relationships (counterparty aggregation + status decay)
 *     → persist               (Mongo + FalkorDB; promotion gate applied)
 *   END / mark_failed
 *
 * Idempotent. The clusterer respects existing topic assignments on
 * :Thread rows so topicIds remain stable across passes. Persist layer
 * never demotes a :Project once promoted and never stomps user-edited
 * project name/status (userEditedAt sentinel).
 *
 * Cost per pass: one Voyage embed batch (~$0.0001 per 1k subject blobs
 * on voyage-3-lite). For Travis's corpus of ~300 recent threads:
 * < $0.0001 / pass. Cheap to run on every refresh tick.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { getTenantDb } from '../../core/db/mongo.js';
import type { TenantId } from '../../core/types/branded.js';
import type {
  CanonicalTopic,
  CanonicalRelationship,
} from '../../core/canonical/email-clusters.js';
import {
  clusterThreadsIntoTopics,
  buildRepresentativeText,
  type ClusterAssignment,
  type ThreadForClustering,
} from './cluster-topics.js';
import { computeRelationships } from './relationship-compute.js';
import {
  persistClusterRefresh,
  type PersistClustersResult,
} from '../../core/canonical/persist-clusters.js';

export type ClusterOutcome =
  | 'clustered'
  | 'no_threads'
  | 'embed_failed'
  | 'persist_failed';

export interface EmailClusterResult {
  outcome:              ClusterOutcome;
  windowDays:           number;
  threadsScanned:       number;
  topicsWritten:        number;
  projectsPromoted:     number;
  relationshipsWritten: number;
  statusFlips:          number;
  reason?:              string;
}

const State = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  windowDays:  Annotation<number>({ default: () => 90, reducer: (_, v) => v }),
  myAddresses: Annotation<string[]>({ default: () => [], reducer: (_, v) => v }),
  // Loaded
  threads:     Annotation<ThreadForClustering[]>({ default: () => [], reducer: (_, v) => v }),
  // From clusterer
  topics:      Annotation<CanonicalTopic[]>({ default: () => [], reducer: (_, v) => v }),
  assignments: Annotation<ClusterAssignment[]>({ default: () => [], reducer: (_, v) => v }),
  // From relationship compute
  relationships: Annotation<CanonicalRelationship[]>({ default: () => [], reducer: (_, v) => v }),
  // From persist
  persisted:   Annotation<PersistClustersResult | null>({ default: () => null, reducer: (_, v) => v }),
  // Terminal markers
  failed:      Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  outcome:     Annotation<ClusterOutcome>({ default: () => 'clustered', reducer: (_, v) => v }),
  reason:      Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});

type S = typeof State.State;

// ── Nodes ──────────────────────────────────────────────────────────────────

async function loadThreadsNode(s: S): Promise<Partial<S>> {
  const db = await getTenantDb(s.tenantId);
  const since = new Date(Date.now() - s.windowDays * 86400_000);

  // 1. Pull :Thread rows from the window.
  const threadDocs = await db.collection('threads').find(
    { lastActivityAt: { $gte: since } },
    {
      projection: {
        _id: 0,
        threadId: 1,
        subject: 1,
        participants: 1,
        messageCount: 1,
        firstSeenAt: 1,
        lastActivityAt: 1,
        topicId: 1,
      },
    },
  ).sort({ lastActivityAt: -1 }).toArray();

  if (threadDocs.length === 0) {
    return { failed: true, outcome: 'no_threads', reason: 'no :Thread rows in window' };
  }

  // 2. For each thread, fetch the newest email body snippet.
  //    One $lookup-style aggregation keeps this single round-trip per
  //    thread; for a 300-thread window that's still <100ms total.
  const newestBodies = new Map<string, string>();
  await Promise.all(threadDocs.map(async (t: any) => {
    const m = await db.collection('emails').find(
      { threadId: t.threadId },
      { projection: { _id: 0, bodyText: 1, snippet: 1, receivedAt: 1 } },
    ).sort({ receivedAt: -1 }).limit(1).next();
    const body = (m?.bodyText ?? m?.snippet ?? '') as string;
    newestBodies.set(t.threadId, body);
  }));

  const threads: ThreadForClustering[] = threadDocs.map((t: any) => ({
    threadId:           t.threadId,
    subject:            t.subject ?? '',
    participants:       Array.isArray(t.participants) ? t.participants : [],
    messageCount:       t.messageCount ?? 1,
    firstSeenAt:        t.firstSeenAt instanceof Date ? t.firstSeenAt : new Date(t.firstSeenAt),
    lastActivityAt:     t.lastActivityAt instanceof Date ? t.lastActivityAt : new Date(t.lastActivityAt),
    topicId:            t.topicId ?? null,
    representativeText: buildRepresentativeText({
      subject:      t.subject ?? '',
      newestBody:   newestBodies.get(t.threadId) ?? '',
      participants: Array.isArray(t.participants) ? t.participants : [],
    }),
  }));

  return { threads };
}

async function clusterTopicsNode(s: S): Promise<Partial<S>> {
  try {
    const r = await clusterThreadsIntoTopics(s.threads, { respectExisting: true });
    return { topics: r.topics, assignments: r.assignments };
  } catch (err: any) {
    return { failed: true, outcome: 'embed_failed', reason: `cluster: ${err?.message ?? err}` };
  }
}

async function computeRelationshipsNode(s: S): Promise<Partial<S>> {
  // The window for relationships is wider than for clustering — we
  // want to recognise dormant relationships (>60d) too. Use
  // max(windowDays, 120) so the cooling/dormant buckets always populate.
  const since = new Date(Date.now() - Math.max(s.windowDays, 120) * 86400_000);
  const r = await computeRelationships({
    tenantId:    s.tenantId,
    myAddresses: s.myAddresses,
    since,
  });
  return { relationships: r.relationships };
}

async function persistNode(s: S): Promise<Partial<S>> {
  try {
    const r = await persistClusterRefresh({
      tenantId:      s.tenantId,
      topics:        s.topics,
      assignments:   s.assignments,
      relationships: s.relationships,
    });
    return { persisted: r };
  } catch (err: any) {
    return { failed: true, outcome: 'persist_failed', reason: `persist: ${err?.message ?? err}` };
  }
}

async function markFailedNode(_s: S): Promise<Partial<S>> { return {}; }

const stopIfFailed = (next: string) => (s: S) => (s.failed ? 'mark_failed' : next);

export function buildEmailClusterGraph() {
  return new StateGraph(State)
    .addNode('load_threads',          loadThreadsNode)
    .addNode('cluster_topics',        clusterTopicsNode)
    .addNode('compute_relationships', computeRelationshipsNode)
    .addNode('persist',               persistNode)
    .addNode('mark_failed',           markFailedNode)
    .addEdge(START, 'load_threads')
    .addConditionalEdges('load_threads',          stopIfFailed('cluster_topics'),        ['cluster_topics',        'mark_failed'])
    .addConditionalEdges('cluster_topics',        stopIfFailed('compute_relationships'), ['compute_relationships', 'mark_failed'])
    .addEdge('compute_relationships', 'persist')
    .addConditionalEdges('persist',               stopIfFailed(END),                     [END,                      'mark_failed'])
    .addEdge('mark_failed', END);
}

let compiled: ReturnType<ReturnType<typeof buildEmailClusterGraph>['compile']> | null = null;

/**
 * Run one cluster + relationship pass for a tenant. Idempotent —
 * stable topicIds, projects only promoted (never demoted), and
 * relationship rows upserted by counterparty hash.
 */
export async function runEmailClusterRefresh(opts: {
  tenantId:    TenantId;
  myAddresses: string[];
  /** Threads since now-N days; relationships use max(N, 120) so
   *  dormant rows still surface. Default 90. */
  windowDays?: number;
}): Promise<EmailClusterResult> {
  if (!compiled) compiled = buildEmailClusterGraph().compile();
  const result = await compiled.invoke({
    tenantId:    opts.tenantId,
    myAddresses: opts.myAddresses.map(a => a.toLowerCase()),
    windowDays:  opts.windowDays ?? 90,
  } as S) as S;
  if (result.failed) {
    return {
      outcome:              result.outcome,
      windowDays:           result.windowDays,
      threadsScanned:       result.threads?.length ?? 0,
      topicsWritten:        0,
      projectsPromoted:     0,
      relationshipsWritten: 0,
      statusFlips:          0,
      reason:               result.reason,
    };
  }
  return {
    outcome:              'clustered',
    windowDays:           result.windowDays,
    threadsScanned:       result.threads.length,
    topicsWritten:        result.persisted?.topicsWritten        ?? 0,
    projectsPromoted:     result.persisted?.projectsPromoted     ?? 0,
    relationshipsWritten: result.persisted?.relationshipsWritten ?? 0,
    statusFlips:          result.persisted?.statusFlips          ?? 0,
  };
}
