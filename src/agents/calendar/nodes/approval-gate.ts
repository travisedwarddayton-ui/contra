/**
 * approval_gate node — human-in-the-loop interrupt.
 *
 * Pauses the graph with LangGraph's `interrupt()` so a UI or chat
 * surface can render the proposed plan to the user and collect an
 * approval decision before any external mutation. Same primitive used
 * in cashflow/graph.ts (Card-delivery approval). The thread_id is
 * checkpointed by MongoDBSaver — the user can resume hours later and
 * the plan picks up exactly where it paused.
 *
 * The decision shape is { approved: boolean, edits?: { blockIds:
 * string[]; action: 'drop' | 'keep' }[] }. v1 supports approve / reject
 * only; per-block edits are reserved for the UI Phase δ work.
 *
 * Behaviour when CALENDAR_REQUIRE_APPROVAL is set to 'false': the gate
 * auto-approves and the graph continues. Default is to require approval
 * — Travis's framing of "the AI is not engineering my calendar" depends
 * on him seeing every plan before it writes.
 */

import { interrupt } from '@langchain/langgraph';
import type { CanonicalWeekPlan } from '../../../core/canonical/week-plan.js';

export interface ApprovalDecision {
  approved: boolean;
  /** If the user rejected, an optional human-readable reason that
   *  flows into the final audit row. */
  reason?:  string;
  /** Per-block edits (Phase δ). Empty in v1. */
  edits?:   Array<{ blockId: string; action: 'drop' | 'keep' }>;
}

export interface ApprovalGateInput {
  plan: CanonicalWeekPlan;
}

export interface ApprovalGateOutput {
  decision: ApprovalDecision;
}

/**
 * The node body. NOT a pure function — `interrupt()` throws a special
 * exception that LangGraph's checkpointer catches and persists. The
 * caller resumes via graph.invoke(..., { config: { configurable: {
 * thread_id }}, ...}) supplying the resume value, which lands as the
 * return value of interrupt() on the next entry.
 */
export function approvalGate(input: ApprovalGateInput): ApprovalGateOutput {
  if (process.env.CALENDAR_REQUIRE_APPROVAL === 'false') {
    return { decision: { approved: true, reason: 'auto-approved (CALENDAR_REQUIRE_APPROVAL=false)' } };
  }

  // Surface the minimal payload the UI needs to render the approval
  // gate. Full plan is in Mongo (audit_pending wrote it); we pass the
  // summary so the interrupt envelope stays small.
  const summary = {
    planId:     input.plan.planId,
    weekStartISO: input.plan.weekStartISO,
    blockCount: input.plan.blocks.length,
    objectiveCount: input.plan.objectives.length,
    rationale:  input.plan.rationale,
    blocks: input.plan.blocks.map(b => ({
      blockId: b.blockId,
      title:   b.title,
      kind:    b.kind ?? null,
      startISO: b.startISO,
      endISO:   b.endISO,
      rationale: b.rationale,
    })),
  };

  // interrupt() returns the value supplied to graph.invoke() on resume.
  // The caller is responsible for shaping that value as ApprovalDecision.
  const resumeValue = interrupt({
    kind:    'calendar_plan_approval',
    summary,
  });
  // LangGraph's interrupt typing is loose; coerce defensively.
  const decision = (resumeValue ?? { approved: false, reason: 'no decision supplied' }) as ApprovalDecision;
  return { decision };
}
