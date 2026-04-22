/**
 * 7-day optimizer — end-to-end ranker.
 *
 * Pipeline:
 *   1. Load candidate task set (deadline in window OR blocking windowed OR recent)
 *   2. Build feature-rich task "documents" for the reranker
 *   3. Reranker pass: semantic relevance to an objective query (optional)
 *   4. Scorer pass: weighted combo of semantic + urgency + importance + blocks + freshness
 *   5. Sort, return with per-task rationale
 *
 * Every step is testable in isolation: the scorer is pure, the reranker is
 * swappable, and the data access layer (loadCandidates / buildContext) is
 * separated from the ranking logic.
 */

import type { CanonicalTask } from '../../core/canonical/task.js';
import {
  scoreTask,
  explainBreakdown,
  InMemoryBlockGraph,
  DEFAULT_WEIGHTS,
  type ScoreWeights,
  type TaskScoreBreakdown,
  type ScoringContext,
} from './scorer.js';
import { makeReranker, type Reranker, type RerankDocument } from './reranker.js';

// ---------------------------------------------------------------------------
// Output shape
// ---------------------------------------------------------------------------

export interface OptimizerResult {
  rankedTasks:     RankedTask[];
  windowDays:      number;
  generatedAt:     Date;
  weights:         ScoreWeights;
  objectiveQuery:  string;
  rerankerApplied: boolean;
  candidatesConsidered: number;
}

export interface RankedTask {
  task:       CanonicalTask;
  rank:       number;
  breakdown:  TaskScoreBreakdown;
  rationale:  string;
  document:   string;    // the text passed to the reranker — exposed for audit
}

// ---------------------------------------------------------------------------
// Context shared by document builder + scorer
// ---------------------------------------------------------------------------

export interface OptimizerContext {
  now:             Date;
  keyContacts:     Set<string>;
  /** contact email → display name (for documents) */
  contactNames:    Map<string, string>;
  /** eventId → event title */
  eventTitles:     Map<string, string>;
  blockGraph:      InMemoryBlockGraph;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface OptimizerOptions {
  objectiveQuery?: string;
  weights?:        Partial<ScoreWeights>;
  useReranker?:    boolean;   // default true if Reranker is available
  windowDays?:     number;    // default 7
}

export async function computeSevenDayPath(
  tenantId: string,
  opts:     OptimizerOptions = {},
): Promise<OptimizerResult> {
  const windowDays = opts.windowDays ?? 7;
  const now        = new Date();
  const horizon    = new Date(now.getTime() + windowDays * 86_400_000);

  const objectiveQuery = opts.objectiveQuery ??
    'Tasks whose completion this week unlocks the most downstream work and whose deadlines cannot slip without a real cost.';

  // 1. Candidates — TODO WP-task-storage
  const candidates = await loadCandidates(tenantId, { now, horizon });
  if (candidates.length === 0) {
    return {
      rankedTasks: [], windowDays, generatedAt: now,
      weights: { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) },
      objectiveQuery, rerankerApplied: false, candidatesConsidered: 0,
    };
  }

  // 2. Context + documents
  const ctx  = await buildOptimizerContext(tenantId, candidates, now);
  const docs: RankedTask['document'][] = candidates.map(t => buildTaskDocument(t, ctx));

  // 3. Optional reranker pass
  const reranker: Reranker | null = (opts.useReranker ?? true) ? makeReranker() : null;
  const semanticById = new Map<string, number>();
  if (reranker) {
    const rerankDocs: RerankDocument[] = candidates.map((t, i) => ({ id: t.taskId, text: docs[i] }));
    try {
      const results = await reranker.rerank({ query: objectiveQuery, documents: rerankDocs });
      for (const r of results) semanticById.set(r.id, r.score);
    } catch (err: any) {
      console.warn(`[optimizer] reranker failed, falling back to signals-only: ${err.message}`);
    }
  }

  // 4. Score
  const scoringCtx: ScoringContext = {
    now,
    keyContacts: ctx.keyContacts,
    blockGraph:  ctx.blockGraph,
  };
  const scored = candidates.map((task, i) => {
    const breakdown = scoreTask(task, scoringCtx, {
      weights:       opts.weights,
      semanticScore: semanticById.get(task.taskId),
    });
    return { task, breakdown, document: docs[i] };
  });

  // 5. Sort + label
  scored.sort((a, b) => b.breakdown.total - a.breakdown.total);
  const rankedTasks: RankedTask[] = scored.map((s, i) => ({
    task:      s.task,
    rank:      i + 1,
    breakdown: s.breakdown,
    rationale: explainBreakdown(s.breakdown),
    document:  s.document,
  }));

  return {
    rankedTasks,
    windowDays,
    generatedAt:          now,
    weights:              rankedTasks[0]?.breakdown.weights ?? { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) },
    objectiveQuery,
    rerankerApplied:      reranker !== null && semanticById.size > 0,
    candidatesConsidered: candidates.length,
  };
}

// ---------------------------------------------------------------------------
// Document builder — the text the reranker scores against.
//
// Context-rich documents are the single biggest driver of reranker quality.
// Every piece of structural info that can go into the text should.
// ---------------------------------------------------------------------------

export function buildTaskDocument(task: CanonicalTask, ctx: OptimizerContext): string {
  const parts: string[] = [];

  parts.push(`Task: ${task.title}`);
  if (task.description) parts.push(task.description);

  if (task.delegatedFrom) {
    const name  = ctx.contactNames.get(task.delegatedFrom) ?? task.delegatedFrom;
    const tier  = ctx.keyContacts.has(task.delegatedFrom.toLowerCase()) ? ' (key contact)' : '';
    parts.push(`From: ${name}${tier}`);
  }

  if (task.deadline) {
    const hours = Math.round((task.deadline.getTime() - ctx.now.getTime()) / 3_600_000);
    const when  = hours < 0 ? `OVERDUE by ${Math.abs(hours)}h` : `due in ${hours}h`;
    parts.push(`Deadline: ${task.deadline.toISOString()} (${when})`);
  }

  if (task.explicitPriority) parts.push(`Priority: ${task.explicitPriority}`);
  if (task.urgencyMarkers.length) parts.push(`Urgency markers: ${task.urgencyMarkers.join(', ')}`);

  if (task.relatedEvents.length) {
    const titles = task.relatedEvents.map(id => ctx.eventTitles.get(id)).filter(Boolean);
    if (titles.length) parts.push(`Related events: ${titles.join('; ')}`);
  }

  const downstream = ctx.blockGraph.downstreamCount(task.taskId);
  if (downstream > 0) parts.push(`Blocks ${downstream} downstream task(s)`);
  if (task.blockedBy.length) parts.push(`Currently blocked by ${task.blockedBy.length} task(s)`);

  const ageDays = Math.round((ctx.now.getTime() - task.createdAt.getTime()) / 86_400_000);
  if (ageDays >= 3) parts.push(`Age: ${ageDays} days`);

  return parts.join('. ');
}

// ---------------------------------------------------------------------------
// Data access — stubbed until the task storage layer lands
// ---------------------------------------------------------------------------

/**
 * Load candidate tasks for a tenant.
 *
 * TODO WP-task-storage:
 *   - Read from Mongo `tasks` collection (new)
 *   - Filter: status='open' AND (deadline in [now, horizon] OR blocks a windowed task OR createdAt < 14d)
 *   - Cap at ~500 candidates to keep reranker costs bounded
 */
async function loadCandidates(
  _tenantId: string,
  _window:   { now: Date; horizon: Date },
): Promise<CanonicalTask[]> {
  // Wiring happens once the extraction pipeline lands rows in `tasks`.
  return [];
}

/**
 * Build the shared context — key contacts, contact names, event titles, and
 * the transitive block graph.
 *
 * TODO WP-task-storage:
 *   - keyContacts from tenant's high-activity senders (top 20 by interaction volume)
 *     and explicit tagging (CRM-connected tenants get tier from deal stage)
 *   - contactNames from canonical Contact collection
 *   - eventTitles from canonical CalendarEvent collection (pending WP-calendar-ingest)
 */
async function buildOptimizerContext(
  _tenantId:  string,
  candidates: CanonicalTask[],
  now:        Date,
): Promise<OptimizerContext> {
  return {
    now,
    keyContacts:  new Set<string>(),
    contactNames: new Map<string, string>(),
    eventTitles:  new Map<string, string>(),
    blockGraph:   new InMemoryBlockGraph(candidates),
  };
}
