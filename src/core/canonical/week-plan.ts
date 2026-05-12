/**
 * Calendar DAG — WeekPlan canonical shape.
 *
 * Travis 2026-05-12 directive: "the AI is not engineering my calendar,
 * rather it's just adding more and more stuff without any logic". This
 * file declares the structured plan the calendar agent produces BEFORE
 * any write. The plan is the DAG; calendar events are projections of
 * its blocks.
 *
 * Shape:
 *
 *   WeekPlan
 *     ├── objectives[]    ranked top-K outcomes the user is trying to ship
 *     ├── blocks[]        concrete [start, end] time-slots, each tied to one objective
 *     └── dependencies[]  block-level "must finish A before B"
 *
 * Persistence:
 *   Mongo `week_plans` collection. One row per planId. Latest plan for
 *   a given weekStartIso is the working version; older ones stay for
 *   audit ("what did we plan when?").
 *
 * Every calendar event the agent writes carries the planId+blockId in
 * its description so the user can trace back to "why is this here?"
 * and the agent can update / delete plan-derived events as a group.
 */

import type { TenantId } from '../types/branded.js';

export type WeekObjectiveSource =
  | 'commitment'      // → Commitment.commitmentId from email DAG α
  | 'action_item'     // → ActionItem.actionId from email DAG α
  | 'holded_invoice'  // → Transaction.transactionId (invoice with due date)
  | 'recurring'       // pattern detected from prior weeks (e.g. weekly review)
  | 'manual';         // user-stated objective ("Close the BAYER renewal")

export interface CanonicalWeekObjective {
  objectiveId: string;
  title:       string;
  /** Where this objective comes from. The agent must NEVER fabricate
   *  objectives — every one must point back to a signal. */
  source:      WeekObjectiveSource;
  /** IDs in the source collection (commitmentIds, actionIds, txnIds,
   *  etc). Lets the UI render "this objective comes from these 3
   *  emails". Empty only when source='manual' or 'recurring'. */
  sourceRefs:  string[];
  deadlineISO: string | null;
  /** Hours of focused work this objective is estimated to need. The
   *  planner uses this to size blocks, NOT to fill blocks. A 6h
   *  objective with a 3-day window can split into 2× 3h or 3× 2h. */
  estimatedHours: number;
  /** 1 (background) .. 5 (must ship). Used for ordering when capacity
   *  is constrained — the planner drops low-importance items first. */
  importance:  number;
  /** 1 (no deadline) .. 5 (overdue). Computed by the planner from
   *  deadlineISO + today; persisted so the UI doesn't recompute. */
  urgency:     number;
  /** One sentence: why this is on the list this week. */
  rationale:   string;
}

export type WeekBlockStatus =
  | 'planned'      // in the DAG, not yet written to Calendar
  | 'written'      // create_event succeeded; eventId set
  | 'completed'    // user marked done (Calendar marker or manual)
  | 'skipped'      // explicitly dropped (failed validation, user-rejected)
  | 'conflicted';  // create_event refused due to overlap with another event

export interface CanonicalWeekBlock {
  blockId:    string;
  objectiveId: string;        // FK → CanonicalWeekObjective.objectiveId
  title:      string;
  startISO:   string;         // ISO 8601 with tz offset
  endISO:     string;
  /** Multi-line description rendered into the event:
   *    line 1: one-sentence WHY this block exists right now
   *    line 2: blank
   *    line 3: "Source: WeekPlan <planId>/<blockId>"
   *    line 4+: rationale (why this day, why this time, what it
   *             unblocks). */
  description: string;
  /** Block IDs that must complete before this block starts. The
   *  validator rejects plans whose blocks violate dependency order. */
  dependsOn:  string[];
  /** Block IDs blocked by this block. Inverse of dependsOn; redundant
   *  but persisted so a single round-trip can render "what does this
   *  unblock?" without walking the graph. */
  unblocks:   string[];
  /** Three-part rationale the planner produced. Required for every
   *  block. Travis 2026-05-12: every slot must justify itself. */
  rationale:  string;
  status:     WeekBlockStatus;
  /** Set when status='written'. The Google Calendar eventId so the
   *  apply layer can update / delete in place. */
  eventId:    string | null;
}

export interface WeekPlanDependency {
  /** Block that must finish first. */
  from: string;
  /** Block that depends on `from`. */
  to:   string;
  reason: string;
}

export interface CanonicalWeekPlan {
  planId:        string;
  tenantId:      TenantId;
  /** Monday 00:00 in user's timezone, ISO 8601. */
  weekStartISO:  string;
  /** Next Monday 00:00 (exclusive end). */
  weekEndISO:    string;
  builtAt:       Date;
  /** Model that produced this plan — pinned so we can audit drift if
   *  a future revision changes outputs. */
  modelUsed:     string;
  objectives:    CanonicalWeekObjective[];
  /** TARGET STATE. The COMPLETE set of agent-authored calendar events
   *  that should exist after this plan reconciles. Travis 2026-05-12:
   *  "the outcome is the purpose of the plan, it seems the plan is
   *  bad." A plan that only describes additions is additive, not
   *  reconciling; the calendar drifts. Blocks here are the target.
   *  The reconciler diffs this against the live calendar:
   *    - existing agent-authored events not in blocks[] → DELETE
   *    - target blocks not on the calendar → CREATE
   *    - matched (title + ±5min start) → KEEP
   *  User-owned events (real meetings, invites) are NEVER touched
   *  regardless of whether they appear in blocks[]. */
  blocks:        CanonicalWeekBlock[];
  /** Real (non-self-authored) events the planner read for overlap
   *  constraint. The reconciler re-reads the live calendar at apply
   *  time so this is informational — but persisting it lets the UI
   *  render "here's what I planned around". */
  preservedEvents: Array<{
    eventId:  string;
    title:    string;
    startISO: string;
    endISO:   string;
  }>;
  dependencies:  WeekPlanDependency[];
  /** Count of signals the planner considered (open commitments + actions
   *  + holded invoices + recurring patterns). The denominator for
   *  "what got onto the calendar". */
  signalsConsidered: number;
  /** Signals the planner deliberately dropped — with reasons. Lets the
   *  UI surface "5 things I didn't schedule and here's why". */
  signalsDropped: Array<{
    kind:    'commitment' | 'action_item' | 'holded_invoice' | 'recurring';
    refId:   string;
    summary: string;
    reason:  string;
  }>;
  /** One paragraph the planner emits explaining the overall shape:
   *  "Heavy Tuesday afternoon, deep work clustered Wed AM, Friday
   *  reserved for unfinished follow-ups…" */
  rationale:     string;
  /** 'proposed' until reconcile_week succeeds;
   *  'applied' once the reconciler has run for this plan;
   *  'superseded' when a later plan for the same weekStartISO exists. */
  status:        'proposed' | 'applied' | 'superseded';
}

/**
 * The agent-marker substring written into every block's description
 * so the reconciler can distinguish "agent-owned" (eligible for
 * delete) from "user-owned" (NEVER touched). Centralised here so the
 * planner, the apply layer, and the safety filters can't drift.
 *
 * IMPORTANT: any change to this string is a breaking change —
 * historical events stop being recognised as agent-owned. Append a
 * new marker rather than editing the old one.
 */
export const AGENT_AUTHORED_MARKERS = [
  'Source: WeekPlan',                      // current — written by the planner
  'Source: Calendar agent optimisation',   // legacy — pre-planner self-authored blocks
] as const;

/** True iff the description marks this event as agent-authored.
 *  The reconciler's hard scope filter. */
export function isAgentAuthored(description: string | null | undefined): boolean {
  const d = description ?? '';
  return AGENT_AUTHORED_MARKERS.some((m) => d.includes(m));
}

/**
 * The raw tool-output shape the LLM returns via propose_week_plan
 * tool-use. Distinct from CanonicalWeekPlan because the platform fills
 * in planId, builtAt, modelUsed, status, and validates the rest.
 */
export interface ProposedWeekPlan {
  objectives:   Array<Omit<CanonicalWeekObjective, 'objectiveId' | 'urgency'> & {
    /** The LLM proposes a temporary objectiveId (e.g., "obj_1") that
     *  the platform rewrites to a stable ULID. blocks[].objectiveId
     *  references this temp id. */
    objectiveId: string;
  }>;
  blocks:       Array<Omit<CanonicalWeekBlock, 'blockId' | 'status' | 'eventId' | 'unblocks'> & {
    blockId:    string;
  }>;
  dependencies: WeekPlanDependency[];
  rationale:    string;
  signalsDropped: CanonicalWeekPlan['signalsDropped'];
}

// ── Validation thresholds ──────────────────────────────────────────────────

/** Hard upper bound on planned blocks per week. Travis 2026-05-12:
 *  "A schedule with 4 carefully-placed blocks reads as intentional."
 *  Any plan emitting more than this is rejected. */
export const WEEK_PLAN_MAX_BLOCKS = 12;

/** Hard lower bound on rationale length per block. Empty rationale =
 *  rejection. */
export const WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS = 20;

/** Default working hours (24h). The planner can override per-tenant
 *  if the prefs are set; for v1 we hard-code reasonable defaults. */
export const WEEK_PLAN_DEFAULT_WORKDAY_START_HOUR = 8;
export const WEEK_PLAN_DEFAULT_WORKDAY_END_HOUR   = 19;
