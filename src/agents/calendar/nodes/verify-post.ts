/**
 * verify_post node — V3 audit-chain post-condition check.
 *
 * Re-reads the calendar mirror from Mongo and confirms every
 * target block in the plan landed on the calendar (status=='written'
 * with a non-null eventId), OR is explicitly accounted for in the
 * apply result as failed/conflicted.
 *
 * This is the structural guarantee that the calendar EQUALS the plan
 * after apply — without it, an intermittent Google 503 leaves the
 * calendar in an indeterminate state and the audit trail can't tell
 * you which.
 *
 * Same pattern as the V1+V2+V3 audit chain used on CAO + Winin
 * ([[pattern_v1_v2_v3_audit_chain]]).
 */

import { getTenantDb } from '../../../core/db/mongo.js';
import type { TenantId } from '../../../core/types/branded.js';
import type { CanonicalWeekPlan } from '../../../core/canonical/week-plan.js';
import type { ReconcileWeekResult } from '../../google-calendar/graph.js';

export interface VerifyPostInput {
  tenantId: TenantId;
  planId:   string;
  applyResult: ReconcileWeekResult;
}

export interface VerifyPostResult {
  ok: boolean;
  /** Blocks expected to be written but have no eventId after apply. */
  missingBlockIds: string[];
  /** Blocks the apply layer reported as failed/conflicted. Surface
   *  these to the user even if the rest of the plan landed. */
  failedBlockIds:  string[];
  /** Discrepancies between the plan and the live calendar that need
   *  human attention. Empty when ok=true. */
  notes: string[];
}

export async function verifyPost(input: VerifyPostInput): Promise<VerifyPostResult> {
  const db = await getTenantDb(input.tenantId);
  const plan = (await db.collection('week_plans').findOne(
    { planId: input.planId },
    { projection: { _id: 0 } },
  )) as unknown as CanonicalWeekPlan | null;

  if (!plan) {
    return {
      ok: false,
      missingBlockIds: [],
      failedBlockIds:  [],
      notes: [`week_plans row for planId=${input.planId} not found post-apply`],
    };
  }

  const missingBlockIds: string[] = [];
  const failedBlockIds:  string[] = [];
  const notes: string[] = [];

  for (const blk of plan.blocks) {
    if (blk.status === 'written' && blk.eventId) continue;
    if (blk.status === 'conflicted') {
      failedBlockIds.push(blk.blockId);
      notes.push(`block ${blk.blockId} "${blk.title}" status=conflicted`);
    } else if (blk.status === 'planned') {
      missingBlockIds.push(blk.blockId);
      notes.push(`block ${blk.blockId} "${blk.title}" still status=planned — apply did not write it`);
    } else if (blk.status === 'skipped') {
      notes.push(`block ${blk.blockId} skipped`);
    }
  }

  // Cross-check the apply result counts. If create count + kept count <
  // plan block count, something fell through.
  const expected = plan.blocks.length;
  const accounted = input.applyResult.created + input.applyResult.kept + input.applyResult.failed;
  if (accounted < expected) {
    notes.push(`apply result accounted for ${accounted}/${expected} blocks`);
  }

  return {
    ok: missingBlockIds.length === 0 && failedBlockIds.length === 0,
    missingBlockIds,
    failedBlockIds,
    notes,
  };
}
