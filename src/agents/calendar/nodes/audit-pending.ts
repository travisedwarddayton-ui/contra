/**
 * audit_pending node — write the proposed plan to Mongo before any
 * external mutation.
 *
 * Same pattern as the CAO DSS / Winin deposit commit graphs
 * ([[pattern_12_node_commit_graph]]): a row exists in week_plans with
 * status='proposed' BEFORE the apply layer touches Google Calendar. If
 * apply crashes mid-way, the row is the durable record of what we
 * intended; verify_post will re-attempt.
 *
 * Side effects:
 *   • Marks any prior plan for the same weekStartISO as 'superseded'.
 *   • Inserts the new plan with status='proposed' and a stable planId.
 */

import { randomUUID } from 'node:crypto';
import { getTenantDb } from '../../../core/db/mongo.js';
import type { TenantId } from '../../../core/types/branded.js';
import {
  type CanonicalWeekPlan,
  type CanonicalWeekObjective,
  type CanonicalWeekBlock,
  type WeekPlanDependency,
} from '../../../core/canonical/week-plan.js';
import type { ProposedObjective } from './select-objectives.js';
import type { JoinedBlocks } from './join-blocks.js';

const PLANNER_MODEL = 'claude-opus-4-7';

export interface AuditPendingInput {
  tenantId:     TenantId;
  weekStartISO: string;
  weekEndISO:   string;
  objectives:   ProposedObjective[];
  joined:       JoinedBlocks;
  preservedEvents: Array<{ eventId: string; title: string; startISO: string; endISO: string }>;
  signalsConsidered: number;
  signalsDropped:    CanonicalWeekPlan['signalsDropped'];
  rationale:    string;
}

export async function auditPending(input: AuditPendingInput): Promise<CanonicalWeekPlan> {
  const planId = 'plan_' + randomUUID().replace(/-/g, '').slice(0, 24);

  // Stamp stable ids on objectives + blocks. Both come in with temp ids
  // (e.g. "obj_1", "blk_call_3") that the LLM assigned; we rewrite them
  // to ULID-style so cross-references stay tight regardless of future
  // re-prompts.
  const objIdMap = new Map<string, string>();
  const objectives: CanonicalWeekObjective[] = input.objectives.map(o => {
    const stable = 'obj_' + randomUUID().replace(/-/g, '').slice(0, 16);
    objIdMap.set(o.objectiveId, stable);
    const urgency = o.deadlineISO
      ? clamp(5 - Math.floor((new Date(o.deadlineISO).getTime() - Date.now()) / 86400_000 / 2), 1, 5)
      : 1;
    return {
      objectiveId:    stable,
      title:          o.title,
      source:         o.source,
      sourceRefs:     o.sourceRefs ?? [],
      deadlineISO:    o.deadlineISO ?? null,
      estimatedHours: Number(o.estimatedHours ?? 0),
      importance:     o.importance,
      urgency,
      rationale:      o.rationale,
    };
  });

  const blkIdMap = new Map<string, string>();
  for (const b of input.joined.blocks) {
    blkIdMap.set(b.blockId, 'blk_' + randomUUID().replace(/-/g, '').slice(0, 16));
  }
  const blocks: CanonicalWeekBlock[] = input.joined.blocks.map(b => {
    const stable = blkIdMap.get(b.blockId)!;
    return {
      blockId:     stable,
      objectiveId: objIdMap.get(b.objectiveId) ?? b.objectiveId,
      title:       b.title,
      kind:        b.kind,
      startISO:    b.startISO,
      endISO:      b.endISO,
      description: ensurePlanMarkerInDescription(b.description, planId, stable),
      dependsOn:   b.dependsOn.map(d => blkIdMap.get(d) ?? d),
      unblocks:    b.unblocks.map(u => blkIdMap.get(u) ?? u),
      rationale:   b.rationale,
      status:      'planned',
      eventId:     null,
    };
  });

  // No standalone WeekPlanDependency[] today — every dep lives on
  // blocks[].dependsOn. Empty array keeps the schema honest.
  const dependencies: WeekPlanDependency[] = [];

  const plan: CanonicalWeekPlan = {
    planId,
    tenantId:      input.tenantId,
    weekStartISO:  input.weekStartISO,
    weekEndISO:    input.weekEndISO,
    builtAt:       new Date(),
    modelUsed:     PLANNER_MODEL,
    objectives,
    blocks,
    preservedEvents:   input.preservedEvents,
    dependencies,
    signalsConsidered: input.signalsConsidered,
    signalsDropped:    input.signalsDropped,
    rationale:         input.rationale,
    status:            'proposed',
  };

  const db = await getTenantDb(input.tenantId);
  await db.collection('week_plans').updateMany(
    { weekStartISO: input.weekStartISO, status: { $ne: 'superseded' } },
    { $set: { status: 'superseded' } },
  );
  await db.collection('week_plans').insertOne(plan as unknown as Record<string, unknown>);

  return plan;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function ensurePlanMarkerInDescription(desc: string, planId: string, blockId: string): string {
  const marker = `Source: WeekPlan ${planId}/${blockId}`;
  if (desc.includes(marker)) return desc;
  const lines = desc.split('\n');
  const sourceIdx = lines.findIndex(l => l.trim().startsWith('Source:'));
  if (sourceIdx >= 0) {
    lines[sourceIdx] = marker;
  } else {
    lines.push('');
    lines.push(marker);
  }
  return lines.join('\n');
}
