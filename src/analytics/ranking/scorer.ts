/**
 * Task scorer — pure, deterministic, testable.
 *
 * Does NOT call any model or service. Combines pre-computed signals into a
 * single 0..1 score with a full breakdown for audit.
 *
 * The reranker's semantic score (if used) is passed in as `opts.semanticScore`;
 * this keeps the scorer itself synchronous and fully unit-testable.
 */

import type { CanonicalTask } from '../../core/canonical/task.js';

export interface ScoreWeights {
  w_sem:   number;   // semantic (reranker)
  w_time:  number;   // urgency from deadline
  w_imp:   number;   // importance from sender + explicit priority + markers
  w_block: number;   // downstream blocking
  w_fresh: number;   // freshness penalty for stale items
}

export const DEFAULT_WEIGHTS: ScoreWeights = {
  w_sem:   0.25,
  w_time:  0.35,
  w_imp:   0.20,
  w_block: 0.15,
  w_fresh: 0.05,
};

export interface ScoringContext {
  now:          Date;
  /** Contacts to treat as high-tier (email addresses, lowercased). */
  keyContacts:  Set<string>;
  /** Per-task blocked-by graph depth — precomputed for efficiency. */
  blockGraph:   BlockGraph;
}

/** Read-only view of the task dependency graph. Precomputed once per scoring pass. */
export interface BlockGraph {
  /** Number of tasks transitively blocked by this task. */
  downstreamCount(taskId: string): number;
}

export interface TaskScoreBreakdown {
  total:          number;
  urgency:        number;
  importance:     number;
  blockWeight:    number;
  freshness:      number;
  semanticScore:  number | null;
  weights:        ScoreWeights;
}

export function scoreTask(
  task: CanonicalTask,
  ctx: ScoringContext,
  opts: { weights?: Partial<ScoreWeights>; semanticScore?: number } = {},
): TaskScoreBreakdown {
  const w = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };

  const urgency        = urgencyScore(task.deadline, ctx.now);
  const importance     = importanceScore(task, ctx);
  const blockWeight    = blockingScore(task.taskId, ctx.blockGraph);
  const freshness      = freshnessScore(task.createdAt, ctx.now);
  const semanticScore  = opts.semanticScore ?? null;

  const total =
    (semanticScore !== null ? w.w_sem * semanticScore : 0) +
    w.w_time  * urgency    +
    w.w_imp   * importance +
    w.w_block * blockWeight +
    w.w_fresh * freshness;

  return { total, urgency, importance, blockWeight, freshness, semanticScore, weights: w };
}

// ---------------------------------------------------------------------------
// Sub-scorers — each returns 0..1
// ---------------------------------------------------------------------------

/**
 * Urgency grows sharply as the deadline approaches.
 * No deadline → low baseline so these aren't buried entirely.
 */
export function urgencyScore(deadline: Date | null, now: Date): number {
  if (!deadline) return 0.10;
  const hoursLeft = (deadline.getTime() - now.getTime()) / 3_600_000;
  if (hoursLeft <= 0)    return 1.00;   // overdue
  if (hoursLeft <   4)   return 0.95;
  if (hoursLeft <  24)   return 0.80;
  if (hoursLeft <  72)   return 0.55;
  if (hoursLeft < 168)   return 0.30;   // inside 7-day window
  return 0.10;
}

/**
 * Importance combines explicit priority, urgency markers, and sender tier.
 */
export function importanceScore(task: CanonicalTask, ctx: ScoringContext): number {
  let score = 0.30;

  if (task.explicitPriority === 'high') score += 0.40;
  if (task.explicitPriority === 'low')  score -= 0.15;

  if (task.delegatedFrom && ctx.keyContacts.has(task.delegatedFrom.toLowerCase())) {
    score += 0.30;
  }

  const markers = task.urgencyMarkers.map(m => m.toLowerCase());
  if (markers.some(m => /\b(asap|urgent|urgente|immediately|eod)\b/.test(m))) {
    score += 0.10;
  }

  return clamp(score);
}

/**
 * A task that unblocks many downstream tasks is high-leverage.
 * Saturates at 5 downstream tasks (beyond that, signal is noisy anyway).
 */
export function blockingScore(taskId: string, graph: BlockGraph): number {
  const n = graph.downstreamCount(taskId);
  if (n <= 0) return 0.10;
  if (n >= 5) return 1.00;
  return 0.20 + (n / 5) * 0.80;
}

/**
 * Freshness penalty — tasks older than 2 days start losing relevance.
 * 14+ days → floor of 0.30.
 */
export function freshnessScore(createdAt: Date, now: Date): number {
  const days = (now.getTime() - createdAt.getTime()) / 86_400_000;
  if (days <  2) return 1.00;
  if (days > 14) return 0.30;
  return 1.00 - ((days - 2) / 12) * 0.70;
}

// ---------------------------------------------------------------------------

function clamp(x: number, lo = 0, hi = 1): number {
  return Math.max(lo, Math.min(hi, x));
}

// ---------------------------------------------------------------------------
// Human-readable rationale for the UI "why this rank" tooltip
// ---------------------------------------------------------------------------

export function explainBreakdown(b: TaskScoreBreakdown): string {
  const parts: string[] = [];
  if (b.urgency     > 0.70) parts.push(`urgency ${pct(b.urgency)} (deadline close)`);
  if (b.importance  > 0.70) parts.push(`importance ${pct(b.importance)} (key stakeholder or priority marker)`);
  if (b.blockWeight > 0.60) parts.push(`blocks ${pct(b.blockWeight)} downstream`);
  if (b.semanticScore !== null && b.semanticScore > 0.70) {
    parts.push(`semantic ${pct(b.semanticScore)} (matches objective)`);
  }
  if (b.freshness < 0.50) parts.push(`freshness ${pct(b.freshness)} (getting stale)`);
  return parts.length ? parts.join(' · ') : `composite ${pct(b.total)}`;
}

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

// ---------------------------------------------------------------------------
// Trivial in-memory BlockGraph implementation — good enough for candidates < 500
// ---------------------------------------------------------------------------

export class InMemoryBlockGraph implements BlockGraph {
  private downstream = new Map<string, Set<string>>();

  constructor(tasks: Pick<CanonicalTask, 'taskId' | 'blocks'>[]) {
    const direct = new Map<string, string[]>();
    for (const t of tasks) direct.set(t.taskId, t.blocks);

    // Transitive closure via DFS — OK because candidate set is bounded (<500).
    const visit = (id: string, acc: Set<string>, seen: Set<string>) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const next of direct.get(id) ?? []) {
        acc.add(next);
        visit(next, acc, seen);
      }
    };

    for (const t of tasks) {
      const acc = new Set<string>();
      visit(t.taskId, acc, new Set());
      acc.delete(t.taskId);
      this.downstream.set(t.taskId, acc);
    }
  }

  downstreamCount(taskId: string): number {
    return this.downstream.get(taskId)?.size ?? 0;
  }
}
