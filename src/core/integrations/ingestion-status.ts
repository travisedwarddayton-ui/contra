/**
 * Per-tenant per-integration ingestion-status accessors.
 *
 * Lifecycle (Travis 2026-05-12 directive — tiered ingest):
 *
 *   pending       → IngestionGraph queued or running its aggregate phase
 *   summary_ready → aggregates landed; agent can answer top-line questions
 *   complete      → month-batch loop exhausted; full history in graph
 *   failed        → IngestionGraph terminated with an error
 *
 * Writes go to the per-tenant `connected_integrations` collection.
 * Read by the chat path so the Holded / Gmail / etc. agents can adapt
 * their answers to what's actually in the graph yet.
 */

import { integrationsCol } from '../db/mongo.js';
import type { TenantId } from '../types/branded.js';

export type IngestionStatus = 'pending' | 'summary_ready' | 'complete' | 'failed';

export interface IngestionState {
  status:              IngestionStatus | undefined;
  startedAt:           Date | null;
  summaryAt:           Date | null;
  completeAt:          Date | null;
  error:               string | null;
  lastIngestedMonth:   string | null;
}

export async function getIngestionState(
  tenantId: TenantId | string,
  integrationId: string,
): Promise<IngestionState> {
  const col = await integrationsCol(String(tenantId));
  const row = await col.findOne(
    { integrationId },
    {
      projection: {
        _id: 0,
        ingestionStatus: 1,
        ingestionStartedAt: 1,
        ingestionSummaryAt: 1,
        ingestionCompleteAt: 1,
        ingestionError: 1,
        lastIngestedMonth: 1,
      },
    },
  ) as Record<string, any> | null;
  return {
    status:              row?.ingestionStatus ?? undefined,
    startedAt:           row?.ingestionStartedAt ?? null,
    summaryAt:           row?.ingestionSummaryAt ?? null,
    completeAt:          row?.ingestionCompleteAt ?? null,
    error:               row?.ingestionError ?? null,
    lastIngestedMonth:   row?.lastIngestedMonth ?? null,
  };
}

export async function markIngestionPending(
  tenantId: TenantId | string,
  integrationId: string,
): Promise<void> {
  const col = await integrationsCol(String(tenantId));
  const now = new Date();
  await col.updateOne(
    { integrationId },
    {
      $set: {
        ingestionStatus:     'pending' as IngestionStatus,
        ingestionStartedAt:  now,
        ingestionError:      null,
      },
      // Clear completion markers in case this is a re-run after a prior
      // complete (e.g. user re-connected or manual re-sync).
      $unset: { ingestionSummaryAt: '', ingestionCompleteAt: '' },
    },
    { upsert: false },
  );
}

export async function markSummaryReady(
  tenantId: TenantId | string,
  integrationId: string,
): Promise<void> {
  const col = await integrationsCol(String(tenantId));
  await col.updateOne(
    { integrationId },
    {
      $set: {
        ingestionStatus:    'summary_ready' as IngestionStatus,
        ingestionSummaryAt: new Date(),
      },
    },
  );
}

export async function markIngestionComplete(
  tenantId: TenantId | string,
  integrationId: string,
  lastIngestedMonth: string | null,
): Promise<void> {
  const col = await integrationsCol(String(tenantId));
  await col.updateOne(
    { integrationId },
    {
      $set: {
        ingestionStatus:     'complete' as IngestionStatus,
        ingestionCompleteAt: new Date(),
        ...(lastIngestedMonth ? { lastIngestedMonth } : {}),
      },
    },
  );
}

export async function markIngestionFailed(
  tenantId: TenantId | string,
  integrationId: string,
  error: string,
): Promise<void> {
  const col = await integrationsCol(String(tenantId));
  await col.updateOne(
    { integrationId },
    {
      $set: {
        ingestionStatus: 'failed' as IngestionStatus,
        ingestionError:  error.slice(0, 500),
      },
    },
  );
}

/** Stamp the most-recent month we successfully pulled. Called from the
 *  month-batch loop after each batch persists. */
export async function recordIngestedMonth(
  tenantId: TenantId | string,
  integrationId: string,
  yyyymm: string,
): Promise<void> {
  const col = await integrationsCol(String(tenantId));
  await col.updateOne(
    { integrationId },
    { $set: { lastIngestedMonth: yyyymm } },
  );
}

/**
 * Convenience for agent system prompts — render a 1-2 sentence preamble
 * describing where the user's data stands so the agent can be honest if
 * it has partial coverage.
 */
export function describeIngestionForAgentPrompt(state: IngestionState): string {
  if (!state.status || state.status === 'complete') return '';
  if (state.status === 'pending') {
    return '\n\n## Ingestion status\nYour data ingestion is still in flight — the aggregate snapshot is loading. Top-line numbers will be answerable within ~30s; detailed history within a minute. If a tool returns empty for now, say so honestly.';
  }
  if (state.status === 'summary_ready') {
    return `\n\n## Ingestion status\nThe aggregate snapshot is ready; the deeper month-by-month backfill is still loading (last completed: ${state.lastIngestedMonth ?? 'recent months only'}). Answer top-line questions confidently; for older history, note that the backfill is in progress.`;
  }
  if (state.status === 'failed') {
    return `\n\n## Ingestion status\nThe data ingestion failed (${state.error ?? 'unknown reason'}). You can answer general questions but should NOT quote specific numbers from the integration — they may be stale or missing. Suggest the user re-connect.`;
  }
  return '';
}
