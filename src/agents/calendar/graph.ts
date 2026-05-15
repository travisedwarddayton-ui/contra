/**
 * CalendarPlanGraph — the engineered week, as a LangGraph StateGraph.
 *
 * Third application of the TargetStateReconciler pattern
 * ([[pattern_12_node_commit_graph]]) after CAO DSS and Winin deposits.
 * Reconciles the plan target (CanonicalWeekPlan.blocks) against the
 * live Google Calendar with the same gate → audit-pending → action →
 * post-condition verify → audit-complete shape that already underwrites
 * Travis's accounting workflows.
 *
 * Topology (see ASCII diagram in the original design doc):
 *
 *   START
 *     → gather_signals       (parallel Mongo reads)
 *     → gate                 (preconditions)
 *     → select_objectives    (LLM #1, narrow)
 *     → budget_capacity      (deterministic free-slot computation)
 *     → classify_objectives  (LLM #2, kind taxonomy)
 *     → shape_blocks         (LLM #3+, per-kind fan-out)
 *     → join_blocks          (topo sort, derive unblocks[])
 *     → validate             (pure, multi-rule)
 *     → repair?              (conditional — narrow-context retry, ≤2)
 *     → audit_pending        (write status=proposed)
 *     → approval_gate        (interrupt() — human review)
 *     → apply_blocks         (drive Google Calendar via existing path)
 *     → verify_post          (re-read, confirm)
 *     → audit_complete       (status=applied + audit row)
 *     → END
 *
 * Per-tenant isolation: every state shape carries TenantId; the graph
 * compiles under compileFor() so every checkpoint write hits the
 * tenant's own Mongo database.
 *
 * Entry points:
 *   • invokePlanWeekGraph     — fresh plan from START to apply
 *   • resumePlanWeekGraph     — resume a thread paused at approval_gate
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import type { CanonicalWeekPlan } from '../../core/canonical/week-plan.js';
import type { ReconcileWeekResult } from '../google-calendar/graph.js';

import { gatherSignals, type GatheredSignal } from './nodes/gather-signals.js';
import { runGate, type GateResult } from './nodes/gate.js';
import { selectObjectives, type ProposedObjective } from './nodes/select-objectives.js';
import { budgetCapacity, type CapacityByDay } from './nodes/budget-capacity.js';
import { classifyObjectives, type ObjectiveKind } from './nodes/classify-objectives.js';
import { shapeBlocks, type ShapedBlock } from './nodes/shape-blocks.js';
import { joinBlocks, type JoinedBlocks } from './nodes/join-blocks.js';
import { validatePlan, type ValidationError } from './nodes/validate-plan.js';
import { repairBlocks, REPAIR_MAX_ATTEMPTS } from './nodes/repair-blocks.js';
import { auditPending } from './nodes/audit-pending.js';
import { approvalGate, type ApprovalDecision } from './nodes/approval-gate.js';
import { applyBlocks } from './nodes/apply-blocks.js';
import { verifyPost, type VerifyPostResult } from './nodes/verify-post.js';
import { auditComplete, type AuditCompleteResult } from './nodes/audit-complete.js';

export const CALENDAR_PLAN_AGENT_ID = makeAgentId('calendar-plan-agent');

// ---------------------------------------------------------------------------
// State shape
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  tenantId:     Annotation<TenantId>,
  weekStartISO: Annotation<string>,
  weekEndISO:   Annotation<string>,

  signals:    Annotation<GatheredSignal | null>({ default: () => null, reducer: (_, v) => v }),
  gateResult: Annotation<GateResult | null>({ default: () => null, reducer: (_, v) => v }),

  objectives:     Annotation<ProposedObjective[]>({ default: () => [], reducer: (_, v) => v }),
  signalsDropped: Annotation<CanonicalWeekPlan['signalsDropped']>({ default: () => [], reducer: (_, v) => v }),

  capacity: Annotation<CapacityByDay[]>({ default: () => [], reducer: (_, v) => v }),
  kinds:    Annotation<ObjectiveKind[]>({ default: () => [], reducer: (_, v) => v }),

  shaped:   Annotation<ShapedBlock[]>({ default: () => [], reducer: (_, v) => v }),
  joined:   Annotation<JoinedBlocks | null>({ default: () => null, reducer: (_, v) => v }),

  validationErrors: Annotation<ValidationError[]>({ default: () => [], reducer: (_, v) => v }),
  repairAttempts:   Annotation<number>({ default: () => 0, reducer: (_, v) => v }),

  plan:         Annotation<CanonicalWeekPlan | null>({ default: () => null, reducer: (_, v) => v }),
  decision:     Annotation<ApprovalDecision | null>({ default: () => null, reducer: (_, v) => v }),
  applyResult:  Annotation<ReconcileWeekResult | null>({ default: () => null, reducer: (_, v) => v }),
  verifyResult: Annotation<VerifyPostResult | null>({ default: () => null, reducer: (_, v) => v }),
  auditResult:  Annotation<AuditCompleteResult | null>({ default: () => null, reducer: (_, v) => v }),
});

type S = typeof State.State;

// ---------------------------------------------------------------------------
// Graph topology
// ---------------------------------------------------------------------------

export const calendarPlanGraphBuilder = new StateGraph(State)
  .addNode('gather_signals', async (s: S) => {
    const signals = await gatherSignals({
      tenantId:     s.tenantId,
      weekStartISO: s.weekStartISO,
      weekEndISO:   s.weekEndISO,
    });
    return { signals };
  })
  .addNode('gate', async (s: S) => {
    const gateResult = runGate({
      weekStartISO: s.weekStartISO,
      weekEndISO:   s.weekEndISO,
      signals:      s.signals!,
    });
    return { gateResult };
  })
  .addNode('select_objectives', async (s: S) => {
    const out = await selectObjectives(s.signals!);
    return { objectives: out.objectives, signalsDropped: out.signalsDropped };
  })
  .addNode('budget_capacity', async (s: S) => {
    const capacity = budgetCapacity({
      weekStartISO:     s.weekStartISO,
      weekEndISO:       s.weekEndISO,
      workdayStartHour: 8,
      workdayEndHour:   19,
      existingEvents:   s.signals!.existingEvents.map(e => ({
        startISO:     e.startISO,
        endISO:       e.endISO,
        isAgentOwned: e.isAgentOwned,
      })),
    });
    return { capacity };
  })
  .addNode('classify_objectives', async (s: S) => {
    const kinds = await classifyObjectives(s.objectives);
    return { kinds };
  })
  .addNode('shape_blocks', async (s: S) => {
    const shaped = await shapeBlocks({
      objectives:   s.objectives,
      kinds:        s.kinds,
      capacity:     s.capacity,
      weekStartISO: s.weekStartISO,
      weekEndISO:   s.weekEndISO,
    });
    return { shaped };
  })
  .addNode('join_blocks', async (s: S) => {
    const joined = joinBlocks({ shaped: s.shaped });
    return { joined };
  })
  .addNode('validate', async (s: S) => {
    const result = validatePlan({
      joined:         s.joined!,
      objectives:     s.objectives,
      existingEvents: s.signals!.existingEvents,
    });
    return { validationErrors: result.errors };
  })
  .addNode('repair', async (s: S) => {
    // Partition: blocks WITHOUT errors keep; blocks WITH errors get
    // re-shaped. The repair LLM gets narrow context — only failing
    // blocks + their specific errors + remaining free slots.
    const failingIds = new Set(s.validationErrors.map(e => e.blockId).filter((x): x is string => !!x));
    const allBlocks = s.joined!.blocks;
    const passing = allBlocks.filter(b => !failingIds.has(b.blockId));
    const failing = allBlocks.filter(b =>  failingIds.has(b.blockId));

    // Subtract passing blocks from capacity to compute remaining slots.
    const remainingCapacity = budgetCapacity({
      weekStartISO:     s.weekStartISO,
      weekEndISO:       s.weekEndISO,
      workdayStartHour: 8,
      workdayEndHour:   19,
      existingEvents:   [
        ...s.signals!.existingEvents.map(e => ({ startISO: e.startISO, endISO: e.endISO, isAgentOwned: e.isAgentOwned })),
        ...passing.map(b => ({ startISO: b.startISO, endISO: b.endISO, isAgentOwned: false })),
      ],
    });

    const repaired = await repairBlocks({
      failingBlocks: failing,
      passingBlocks: passing,
      errors:        s.validationErrors,
      capacity:      remainingCapacity,
      weekStartISO:  s.weekStartISO,
      weekEndISO:    s.weekEndISO,
    });

    // Re-join passing + repaired and re-validate next round.
    const shaped = [...passing, ...repaired];
    const joined = joinBlocks({ shaped });
    const re = validatePlan({
      joined,
      objectives:     s.objectives,
      existingEvents: s.signals!.existingEvents,
    });
    return {
      shaped,
      joined,
      validationErrors: re.errors,
      repairAttempts:   s.repairAttempts + 1,
    };
  })
  .addNode('audit_pending', async (s: S) => {
    const plan = await auditPending({
      tenantId:     s.tenantId,
      weekStartISO: s.weekStartISO,
      weekEndISO:   s.weekEndISO,
      objectives:   s.objectives,
      joined:       s.joined!,
      preservedEvents: s.signals!.existingEvents
        .filter(e => !e.isAgentOwned)
        .map(e => ({ eventId: e.eventId, title: e.title, startISO: e.startISO, endISO: e.endISO })),
      signalsConsidered:
        s.signals!.commitments.length +
        s.signals!.actionItems.length +
        s.signals!.invoices.length +
        s.signals!.recurringPatterns.length,
      signalsDropped: s.signalsDropped,
      rationale:      '',  // plan-wide rationale could be a follow-up LLM call; left empty in v1
    });
    return { plan };
  })
  .addNode('approval_gate', (s: S) => {
    const { decision } = approvalGate({ plan: s.plan! });
    return { decision };
  })
  .addNode('apply_blocks', async (s: S) => {
    const applyResult = await applyBlocks({ tenantId: s.tenantId, planId: s.plan!.planId });
    return { applyResult };
  })
  .addNode('verify_post', async (s: S) => {
    const verifyResult = await verifyPost({
      tenantId:    s.tenantId,
      planId:      s.plan!.planId,
      applyResult: s.applyResult!,
    });
    return { verifyResult };
  })
  .addNode('audit_complete', async (s: S) => {
    const auditResult = await auditComplete({
      tenantId:     s.tenantId,
      planId:       s.plan!.planId,
      decision:     s.decision ?? { approved: false, reason: 'no decision recorded' },
      applyResult:  s.applyResult ?? undefined,
      verifyResult: s.verifyResult ?? undefined,
    });
    return { auditResult };
  })
  // ── Edges ──────────────────────────────────────────────────────────────
  .addEdge(START, 'gather_signals')
  .addEdge('gather_signals', 'gate')
  .addConditionalEdges('gate', (s) =>
    s.gateResult?.status === 'pass' ? 'select_objectives' : END,
  )
  .addEdge('select_objectives', 'budget_capacity')
  .addEdge('budget_capacity', 'classify_objectives')
  .addEdge('classify_objectives', 'shape_blocks')
  .addEdge('shape_blocks', 'join_blocks')
  .addEdge('join_blocks', 'validate')
  .addConditionalEdges('validate', (s) => {
    if (s.validationErrors.length === 0) return 'audit_pending';
    if (s.repairAttempts >= REPAIR_MAX_ATTEMPTS) return END;
    return 'repair';
  })
  .addEdge('repair', 'validate')
  .addEdge('audit_pending', 'approval_gate')
  .addConditionalEdges('approval_gate', (s) =>
    s.decision?.approved ? 'apply_blocks' : 'audit_complete',
  )
  .addEdge('apply_blocks', 'verify_post')
  .addEdge('verify_post', 'audit_complete')
  .addEdge('audit_complete', END);

// ---------------------------------------------------------------------------
// Public invokers
// ---------------------------------------------------------------------------

export interface InvokePlanWeekResult {
  threadId:     string;
  paused:       boolean;
  /** Present when the gate refused or validation failed past retries. */
  refused?:     { code: string; reason: string };
  /** Present when paused at approval_gate (Travis still needs to approve). */
  pendingPlan?: {
    planId:     string;
    weekStartISO: string;
    blockCount: number;
  };
  /** Present once the plan landed (paused === false, refused === undefined). */
  applied?:     {
    planId:      string;
    finalStatus: 'applied' | 'rejected' | 'failed';
    apply?:      ReconcileWeekResult;
    verify?:     VerifyPostResult;
  };
}

/**
 * Start a plan run. Returns either a refusal, a pending-approval
 * envelope, or the final apply result depending on how far the graph
 * progressed.
 */
export async function invokePlanWeekGraph(opts: {
  tenantId:     TenantId;
  weekStartISO: string;
  weekEndISO:   string;
}): Promise<InvokePlanWeekResult> {
  const compiled = await compileFor(opts.tenantId, calendarPlanGraphBuilder);
  return runOrResume(compiled, opts.tenantId, undefined, {
    tenantId:     opts.tenantId,
    weekStartISO: opts.weekStartISO,
    weekEndISO:   opts.weekEndISO,
  });
}

/**
 * Resume a thread that paused at approval_gate. The decision lands as
 * the return value of `interrupt()` inside the gate node.
 */
export async function resumePlanWeekGraph(opts: {
  tenantId: TenantId;
  threadId: string;
  decision: ApprovalDecision;
}): Promise<InvokePlanWeekResult> {
  const compiled = await compileFor(opts.tenantId, calendarPlanGraphBuilder);
  // ApprovalDecision is structurally Record<string, unknown>-compatible
  // (boolean + optional string + optional array) but TS doesn't infer
  // the index signature. Cast at the call boundary.
  return runOrResume(compiled, opts.tenantId, opts.threadId, opts.decision as unknown as Record<string, unknown>);
}

async function runOrResume(
  compiled: any,
  tenantId: TenantId,
  threadIdStr: string | undefined,
  input: Record<string, unknown>,
): Promise<InvokePlanWeekResult> {
  let threadId = threadIdStr ?? '';
  let result: any = null;
  try {
    const r = await invokeAgent({
      tenantId,
      agentId: CALENDAR_PLAN_AGENT_ID,
      graph:   compiled,
      input,
      threadIdStr,
    });
    threadId = r.thread_id;
    result = r.result;
  } catch (err: any) {
    // LangGraph throws on interrupt; harvest the thread_id from the
    // checkpointer state so the caller can resume.
    if (!/interrupt/i.test(String(err?.message ?? err))) throw err;
    // We didn't get a result; treat as paused. The thread_id was set
    // in invokeAgent before the throw via the configurable.thread_id —
    // but we only know it here if invokeAgent caught and returned. For
    // safety, surface the error to the caller.
    return {
      threadId: threadIdStr ?? '',
      paused:   true,
      refused:  { code: 'interrupt_lost', reason: `interrupt observed without recoverable thread id: ${err?.message ?? err}` },
    };
  }

  const state = result as S;
  if (state?.gateResult?.status === 'refuse') {
    return {
      threadId,
      paused: false,
      refused: { code: state.gateResult.code, reason: state.gateResult.reason },
    };
  }
  if (state?.validationErrors?.length && !state?.plan) {
    return {
      threadId,
      paused: false,
      refused: { code: 'validation_exhausted', reason: `validation failed after ${state.repairAttempts} repair attempts: ${state.validationErrors.map(e => e.code).join(', ')}` },
    };
  }
  if (state?.plan && !state?.auditResult) {
    return {
      threadId,
      paused: true,
      pendingPlan: {
        planId:       state.plan.planId,
        weekStartISO: state.plan.weekStartISO,
        blockCount:   state.plan.blocks.length,
      },
    };
  }
  return {
    threadId,
    paused: false,
    applied: state?.plan ? {
      planId:      state.plan.planId,
      finalStatus: state.auditResult?.finalStatus ?? 'failed',
      apply:       state.applyResult ?? undefined,
      verify:      state.verifyResult ?? undefined,
    } : undefined,
  };
}
