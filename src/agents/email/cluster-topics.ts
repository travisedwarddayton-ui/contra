/**
 * Greedy cosine clusterer over per-tenant :Thread records.
 *
 * Phase β.3 of the email DAG plan (Travis 2026-05-12). Input is the
 * Mongo `threads` collection for a tenant (last N days); output is a
 * list of :Topic clusters + per-thread topic assignments.
 *
 * Approach (kept deliberately simple — no Python sidecar):
 *
 *   1. For each thread, build a representative text:
 *        subject (latest)  +  first 200 chars of the newest message body
 *      The signal is concentrated in subject + opening lines; deeper
 *      bodies add noise.
 *   2. Embed all texts in one Voyage batch with voyage-3-lite.
 *   3. Greedy assign each thread (newest first):
 *        - For each existing cluster, score cosine(thread.vec, centroid).
 *        - If max score ≥ TOPIC_COSINE_THRESHOLD, attach to that cluster
 *          and update its running centroid.
 *        - Else seed a new cluster with this thread as the seed.
 *   4. Derive topic names from the top n-grams of subjects in the cluster.
 *
 * O(n²) in worst case but n ≤ ~500 threads in a 90d window for a single
 * user, so the whole pass runs in <500ms (excluding the embedding call,
 * which is the dominant cost — one batched HTTP request).
 *
 * Idempotent: re-running over the same input yields the same topicId
 * for each cluster (deterministic by seedThreadId + sha256). Threads
 * that already have a topicId can be respected via the `respectExisting`
 * option — the clusterer will refuse to re-seed a thread already
 * assigned to a stable topic, which keeps topicIds stable as new
 * threads arrive.
 */

import { createHash } from 'node:crypto';
import { generateEmbeddingsBatch } from '../../core/embeddings.js';
import {
  TOPIC_COSINE_THRESHOLD,
  type CanonicalTopic,
} from '../../core/canonical/email-clusters.js';

export interface ThreadForClustering {
  threadId:        string;
  subject:         string;
  /** Subject-line + opening-paragraph blob fed to the embedder. */
  representativeText: string;
  participants:    string[];        // de-duped email addresses
  messageCount:    number;
  firstSeenAt:     Date;
  lastActivityAt:  Date;
  /** Existing topic assignment if the thread was clustered in a prior
   *  pass. Honoured when respectExisting=true so topicIds stay stable. */
  topicId?:        string | null;
}

export interface ClusterAssignment {
  threadId: string;
  topicId:  string;
}

export interface ClusterTopicsResult {
  topics:      CanonicalTopic[];
  assignments: ClusterAssignment[];
}

export interface ClusterTopicsOpts {
  /** Threshold to override TOPIC_COSINE_THRESHOLD (mostly for tests).  */
  cosineThreshold?: number;
  /** When true, threads with an existing topicId keep it and become the
   *  cluster seed; new threads only attach when above threshold. Used
   *  in incremental refreshes so old topic IDs remain stable. */
  respectExisting?: boolean;
  /** Override embedder for tests / offline runs. */
  embedFn?: (texts: string[]) => Promise<number[][]>;
}

/**
 * Stable topicId derivation: sha256 of the seed thread's id. The seed
 * thread is whichever thread first creates the cluster (after we sort
 * by lastActivityAt asc so seeding is deterministic).
 */
export function deriveTopicId(seedThreadId: string): string {
  return 'topic_' + createHash('sha256').update(seedThreadId).digest('hex').slice(0, 24);
}

export async function clusterThreadsIntoTopics(
  threads: ThreadForClustering[],
  opts: ClusterTopicsOpts = {},
): Promise<ClusterTopicsResult> {
  if (threads.length === 0) return { topics: [], assignments: [] };

  const threshold = opts.cosineThreshold ?? TOPIC_COSINE_THRESHOLD;
  const embed     = opts.embedFn ?? ((texts: string[]) => generateEmbeddingsBatch(texts));

  // Embed every thread's representative text in one batch.
  const vecs = await embed(threads.map(t => t.representativeText));
  if (vecs.length !== threads.length) {
    throw new Error(`cluster: embedder returned ${vecs.length} vectors for ${threads.length} threads`);
  }

  // Sort by lastActivityAt asc so older threads seed clusters first —
  // newer threads attach to existing clusters when similar. This is
  // important for ID stability: yesterday's thread should anchor today's
  // cluster, not the other way around.
  const ordered = threads
    .map((t, i) => ({ t, vec: vecs[i] }))
    .sort((a, b) => a.t.lastActivityAt.getTime() - b.t.lastActivityAt.getTime());

  interface ClusterState {
    topicId:         string;
    seedThreadId:    string;
    centroid:        number[];
    threadIds:       string[];
    participants:    Set<string>;
    messageCount:    number;
    firstSeenAt:     Date;
    lastActivityAt:  Date;
    subjects:        string[];      // for n-gram naming
  }
  const clusters: ClusterState[] = [];
  const assignments: ClusterAssignment[] = [];

  // Phase 1: respect existing assignments as cluster seeds.
  if (opts.respectExisting) {
    const seeded = new Map<string, ClusterState>();
    for (const { t, vec } of ordered) {
      if (t.topicId) {
        let cs = seeded.get(t.topicId);
        if (!cs) {
          cs = {
            topicId:        t.topicId,
            seedThreadId:   t.threadId,
            centroid:       vec.slice(),
            threadIds:      [t.threadId],
            participants:   new Set(t.participants),
            messageCount:   t.messageCount,
            firstSeenAt:    t.firstSeenAt,
            lastActivityAt: t.lastActivityAt,
            subjects:       [t.subject],
          };
          seeded.set(t.topicId, cs);
          clusters.push(cs);
        } else {
          cs.centroid = runningMean(cs.centroid, cs.threadIds.length, vec);
          cs.threadIds.push(t.threadId);
          cs.messageCount += t.messageCount;
          for (const p of t.participants) cs.participants.add(p);
          if (t.firstSeenAt    < cs.firstSeenAt)    cs.firstSeenAt    = t.firstSeenAt;
          if (t.lastActivityAt > cs.lastActivityAt) cs.lastActivityAt = t.lastActivityAt;
          cs.subjects.push(t.subject);
        }
        assignments.push({ threadId: t.threadId, topicId: t.topicId });
      }
    }
  }

  // Phase 2: greedy assign every (unassigned) thread.
  for (const { t, vec } of ordered) {
    if (opts.respectExisting && t.topicId) continue;

    // Find the existing cluster whose centroid is closest.
    let bestScore = -1;
    let best: ClusterState | null = null;
    for (const c of clusters) {
      const s = cosineSim(vec, c.centroid);
      if (s > bestScore) { bestScore = s; best = c; }
    }

    if (best && bestScore >= threshold) {
      best.centroid = runningMean(best.centroid, best.threadIds.length, vec);
      best.threadIds.push(t.threadId);
      best.messageCount += t.messageCount;
      for (const p of t.participants) best.participants.add(p);
      if (t.firstSeenAt    < best.firstSeenAt)    best.firstSeenAt    = t.firstSeenAt;
      if (t.lastActivityAt > best.lastActivityAt) best.lastActivityAt = t.lastActivityAt;
      best.subjects.push(t.subject);
      assignments.push({ threadId: t.threadId, topicId: best.topicId });
    } else {
      const cs: ClusterState = {
        topicId:        deriveTopicId(t.threadId),
        seedThreadId:   t.threadId,
        centroid:       vec.slice(),
        threadIds:      [t.threadId],
        participants:   new Set(t.participants),
        messageCount:   t.messageCount,
        firstSeenAt:    t.firstSeenAt,
        lastActivityAt: t.lastActivityAt,
        subjects:       [t.subject],
      };
      clusters.push(cs);
      assignments.push({ threadId: t.threadId, topicId: cs.topicId });
    }
  }

  // Materialise CanonicalTopic rows + topic names.
  const topics: CanonicalTopic[] = clusters.map(c => {
    const lifespanMs = c.lastActivityAt.getTime() - c.firstSeenAt.getTime();
    const lifespanDays = Math.max(0, Math.round(lifespanMs / 86400_000));
    return {
      topicId:         c.topicId,
      seedThreadId:    c.seedThreadId,
      name:            deriveTopicName(c.subjects),
      topParticipants: topParticipantsOf(c.participants, 5),
      threadCount:     c.threadIds.length,
      messageCount:    c.messageCount,
      participantCount: c.participants.size,
      firstSeenAt:     c.firstSeenAt,
      lastActivityAt:  c.lastActivityAt,
      lifespanDays,
      promoted:        false,         // persist layer flips this when a Project exists
    };
  });

  return { topics, assignments };
}

// ── Naming + math helpers ──────────────────────────────────────────────────

/**
 * Topic name = the most common 2-4 word subject substring across the
 * cluster's subjects. Strips "Re:" / "Fwd:" prefixes. Falls back to the
 * first cleaned subject when no shared n-gram dominates.
 */
export function deriveTopicName(subjects: string[]): string {
  if (subjects.length === 0) return 'Untitled topic';
  const cleaned = subjects.map(s =>
    s.replace(/^(re|fwd|fw)\s*:\s*/gi, '').replace(/\s+/g, ' ').trim()
  ).filter(Boolean);
  if (cleaned.length === 0) return 'Untitled topic';
  if (cleaned.length === 1) return cleaned[0].slice(0, 80);

  // Token-level n-gram frequency (n=2..4). Lowercased for the count
  // but the display value uses the most common original casing.
  const counts = new Map<string, { count: number; display: string }>();
  for (const subj of cleaned) {
    // Keep ≥2-char tokens so substrings like "Q4", "AI", "EU" survive —
    // they're often the most distinguishing words in a subject. Stop-words
    // pruning still kills "in/of/to/at" noise.
    const tokens = subj.split(' ').filter(t => t.length >= 2 && !STOPWORDS.has(t.toLowerCase()));
    for (let n = 4; n >= 2; n--) {
      for (let i = 0; i <= tokens.length - n; i++) {
        const window = tokens.slice(i, i + n).join(' ');
        const key = window.toLowerCase();
        const entry = counts.get(key);
        if (entry) {
          entry.count += 1;
          if (window === window.toLowerCase()) entry.display = window;
        } else {
          counts.set(key, { count: 1, display: window });
        }
      }
    }
  }
  let best: { count: number; display: string } | null = null;
  for (const v of counts.values()) {
    if (!best || v.count > best.count || (v.count === best.count && v.display.length > best.display.length)) {
      best = v;
    }
  }
  if (best && best.count >= 2) return best.display.slice(0, 80);
  return cleaned[0].slice(0, 80);
}

const STOPWORDS = new Set([
  // 2-letter
  'is','it','in','of','to','at','on','an','as','by','be','or','if','my','me','we','do','no','so','up','us',
  // 3+-letter
  'the','and','for','you','your','from','with','this','that','have','has',
  'are','was','were','been','our','their','his','her','its','can','will',
  'just','some','any','all','one','two','new','about','here','there','than',
]);

function topParticipantsOf(set: Set<string>, k: number): string[] {
  return Array.from(set).slice(0, k);
}

/**
 * Numerically stable running-mean update for a vector. Given the
 * existing centroid + the count of vectors that produced it + the new
 * vector, return the updated centroid.
 */
function runningMean(centroid: number[], n: number, next: number[]): number[] {
  const out = new Array(centroid.length);
  for (let i = 0; i < centroid.length; i++) {
    out[i] = centroid[i] + (next[i] - centroid[i]) / (n + 1);
  }
  return out;
}

export function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Build the representative text fed to the embedder. Lives here so the
 * shape stays consistent between fresh and incremental clustering.
 */
export function buildRepresentativeText(args: {
  subject: string;
  newestBody:   string;
  participants: string[];
}): string {
  const subj = args.subject.replace(/\s+/g, ' ').trim();
  const body = (args.newestBody ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  // Including a small slice of participant addresses lets the
  // clusterer separate same-subject threads with different audiences
  // (e.g., two distinct "Invoice" threads with different vendors).
  const who  = args.participants.slice(0, 4).join(' ');
  return `Subject: ${subj}\nWith: ${who}\n${body}`;
}
