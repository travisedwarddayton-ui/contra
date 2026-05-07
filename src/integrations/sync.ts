/**
 * Integration sync dispatcher
 *
 * Called immediately after markConnected() — pulls the last 100 records from
 * the source system and builds the tenant's FalkorDB graph.
 * Runs in the background (fire-and-forget from the HTTP request).
 */

// gmail legacy connector retired in Phase 3 — gmail-agent + mcp-gmail own sync via BullMQ.
// Note: core/auth.ts still calls syncIntegrationBackground('gmail') after Google OAuth
// at sign-in; the dispatcher below treats 'gmail' as a no-op now (the agent's
// scheduled refresh will pull recent messages within 15 min of connect).
// outlook legacy connector retired in Phase 3a — outlook-agent + mcp-outlook own sync via BullMQ.
// toast legacy connector retired in Phase 3c — toast-agent + mcp-toast own sync via BullMQ.
import { syncR365 }            from './connectors/r365/index.js';
// holded legacy connector retired in Phase 2 — holded-agent + mcp-holded own sync via BullMQ.
// stripe legacy connector retired in Phase 1 — stripe-agent owns sync via BullMQ refresh queue.
// google_calendar legacy connector retired in Phase 3d — gcal-agent + mcp-google-calendar own sync via BullMQ.
import { syncTheFork }         from './connectors/thefork/index.js';
import { syncGoogleDrive }     from './connectors/google-drive/index.js';
import { syncGoogleBusiness }  from './connectors/google-business/index.js';

export interface SyncResult {
  written:  number;
  embedded: number;
  errors:   string[];
}

/**
 * Dispatch initial sync for a freshly connected integration.
 *
 * @param tenantId      Tenant whose graph to populate
 * @param integrationId Integration slug: 'r365' | 'thefork' | 'google_drive' | 'google_business'
 *                      (agent-backed: 'gmail' | 'outlook' | 'toast' | 'holded' | 'stripe' | 'google_calendar' — no-ops here)
 * @param accountId     For email integrations — the EmailAccount UUID
 */
export async function syncIntegration(
  tenantId:      string,
  integrationId: string,
  accountId?:    string,
): Promise<SyncResult> {
  const result: SyncResult = { written: 0, embedded: 0, errors: [] };

  console.log(`[sync] Starting initial sync: tenant=${tenantId} integration=${integrationId}`);

  try {
    switch (integrationId) {
      case 'gmail': {
        // No-op — gmail-agent (rev-4) owns sync via BullMQ refresh queue.
        // Sign-in triggers it via the new connect flow; existing legacy
        // path is retained only as a soft-fallback.
        break;
      }

      case 'outlook': {
        // No-op — outlook-agent (rev-4) owns sync via BullMQ refresh queue.
        break;
      }

      case 'toast': {
        // No-op — toast-agent (rev-4) owns sync via BullMQ refresh queue.
        break;
      }

      case 'r365': {
        const r = await syncR365(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'holded': {
        // No-op — holded-agent (rev-4) owns its own sync via BullMQ refresh queue.
        break;
      }

      case 'stripe': {
        // No-op in this dispatcher — stripe-agent (rev-4) owns its own sync via
        // BullMQ refresh queue scheduled at connect time. See server.ts
        // POST /api/integrations/stripe/connect and core/agents/workers.ts.
        break;
      }

      case 'thefork': {
        const r = await syncTheFork(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'google_calendar': {
        // No-op — gcal-agent (rev-4) owns sync via BullMQ refresh queue.
        break;
      }

      case 'google_drive': {
        const r = await syncGoogleDrive(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'google_business': {
        const r = await syncGoogleBusiness(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      default:
        console.log(`[sync] No sync implemented for integration: ${integrationId}`);
    }

    console.log(
      `[sync] Complete: tenant=${tenantId} integration=${integrationId} ` +
      `written=${result.written} embedded=${result.embedded}`,
    );
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    result.errors.push(msg);
    console.error(`[sync] Failed: tenant=${tenantId} integration=${integrationId}: ${msg}`);
  }

  return result;
}

/**
 * Fire-and-forget wrapper — use this from HTTP handlers so the response
 * returns immediately while sync runs in the background.
 */
export function syncIntegrationBackground(
  tenantId:      string,
  integrationId: string,
  accountId?:    string,
): void {
  syncIntegration(tenantId, integrationId, accountId).catch(err => {
    console.error(`[sync] Unhandled background error: ${err?.message ?? err}`);
  });
}
