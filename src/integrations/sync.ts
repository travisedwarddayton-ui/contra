/**
 * Integration sync dispatcher
 *
 * Called immediately after markConnected() — pulls the last 100 records from
 * the source system and builds the tenant's FalkorDB graph.
 * Runs in the background (fire-and-forget from the HTTP request).
 */

import { syncGmail }           from './connectors/gmail/index.js';
import { syncOutlook }         from './connectors/outlook/index.js';
import { syncToast }           from './connectors/toast/index.js';
import { syncR365 }            from './connectors/r365/index.js';
import { syncHolded }          from './connectors/holded/index.js';
import { syncStripe }          from './connectors/stripe/index.js';
import { syncTheFork }         from './connectors/thefork/index.js';
import { syncGoogleCalendar }  from './connectors/google-calendar/index.js';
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
 * @param integrationId Integration slug: 'gmail' | 'outlook' | 'toast' | 'r365'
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
        if (!accountId) throw new Error('accountId required for gmail sync');
        const r = await syncGmail(tenantId, accountId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'outlook': {
        if (!accountId) throw new Error('accountId required for outlook sync');
        const r = await syncOutlook(tenantId, accountId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'toast': {
        const r = await syncToast(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'r365': {
        const r = await syncR365(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'holded': {
        const r = await syncHolded(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'stripe': {
        const r = await syncStripe(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'thefork': {
        const r = await syncTheFork(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
        break;
      }

      case 'google_calendar': {
        const r = await syncGoogleCalendar(tenantId);
        result.written  = r.written;
        result.embedded = r.embedded;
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
