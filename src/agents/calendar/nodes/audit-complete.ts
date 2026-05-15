/**
 * audit_complete node — finalize the plan's audit row.
 *
 * Flips the WeekPlan status to 'applied' (or 'failed' if verify_post
 * surfaced unrecoverable issues) and writes a single audit document
 * summarising the run.
 *
 * The audit row is the artifact that lets a future Claude session
 * answer "why did the Synchrony call land on Tuesday at 10:00?" —
 * trace plan_audit by planId, see which node produced which block, and
 * read the rationale verbatim.
 */

import { getTenantDb } from '../../../core/db/mongo.js';
import type { TenantId } from '../../../core/types/branded.js';
import type { ReconcileWeekResult } from '../../google-calendar/graph.js';
import type { ApprovalDecision } from './approval-gate.js';
import type { VerifyPostResult } from './verify-post.js';

export interface AuditCompleteInput {
  tenantId:     TenantId;
  planId:       string;
  decision:     ApprovalDecision;
  applyResult?: ReconcileWeekResult;
  verifyResult?: VerifyPostResult;
}

export interface AuditCompleteResult {
  finalStatus: 'applied' | 'rejected' | 'failed';
  auditId:     string;
}

export async function auditComplete(input: AuditCompleteInput): Promise<AuditCompleteResult> {
  const db = await getTenantDb(input.tenantId);

  let finalStatus: AuditCompleteResult['finalStatus'];
  if (!input.decision.approved) {
    finalStatus = 'rejected';
  } else if (!input.verifyResult || input.verifyResult.ok === false) {
    finalStatus = 'failed';
  } else {
    finalStatus = 'applied';
  }

  // For 'rejected' the WeekPlan stays 'proposed' (it was never applied)
  // — we record the rejection in the audit collection but don't
  // overwrite the plan status, so the UI can still show "the plan you
  // rejected on $date".
  if (finalStatus === 'applied' || finalStatus === 'failed') {
    await db.collection('week_plans').updateOne(
      { planId: input.planId },
      { $set: { status: finalStatus === 'applied' ? 'applied' : 'proposed' } },
    );
  }

  const auditDoc = {
    auditId:     `audit_${input.planId}_${Date.now()}`,
    planId:      input.planId,
    finalStatus,
    decision:    input.decision,
    apply:       input.applyResult ? {
      created:   input.applyResult.created,
      deleted:   input.applyResult.deleted,
      kept:      input.applyResult.kept,
      preserved: input.applyResult.preserved,
      failed:    input.applyResult.failed,
    } : null,
    verify:      input.verifyResult ?? null,
    completedAt: new Date(),
  };
  await db.collection('plan_audit').insertOne(auditDoc as Record<string, unknown>);

  return { finalStatus, auditId: auditDoc.auditId };
}
