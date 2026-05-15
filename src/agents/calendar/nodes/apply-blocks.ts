/**
 * apply_blocks node — drive Google Calendar from the reconciler diff.
 *
 * Thin wrapper around the existing invokeReconcileWeek path
 * (src/agents/google-calendar/graph.ts). The graph node here exists so
 * the CalendarPlanGraph has a clean apply step that:
 *
 *   • is a single named node (so the audit chain reads cleanly),
 *   • returns the canonical ReconcileWeekResult shape, and
 *   • can be retried in isolation if Google rate-limits.
 *
 * We deliberately do NOT re-implement the create/delete loop here —
 * that logic is already battle-tested in google-calendar/graph.ts and
 * server-side gated (the marker-guarded delete_event MCP tool re-checks
 * isAgentAuthored before every delete).
 */

import type { TenantId } from '../../../core/types/branded.js';
import {
  invokeReconcileWeek,
  type ReconcileWeekResult,
} from '../../google-calendar/graph.js';

export interface ApplyBlocksInput {
  tenantId: TenantId;
  planId:   string;
}

export async function applyBlocks(input: ApplyBlocksInput): Promise<ReconcileWeekResult> {
  return invokeReconcileWeek(input.tenantId, input.planId);
}
