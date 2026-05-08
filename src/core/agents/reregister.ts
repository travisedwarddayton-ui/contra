/**
 * Boot-time MCP re-register.
 *
 * Per-tenant mcporter.json holds the live OAuth access tokens for each
 * MCP-backed integration. That file lives on disk under /var/contra/tenants/
 * and isn't strictly the source of truth — Mongo `connected_integrations` is.
 * If the disk file is missing (fresh container, lost volume, manual reset)
 * the chat agent's MCP-tool discovery returns nothing and integrations
 * silently look broken even though Mongo says they're connected.
 *
 * This module runs at boot and reconciles: for every tenant, for every
 * integration in `connected_integrations`, call the appropriate agent's
 * `invokeConnect` (idempotent) which rewrites the mcporter.json entry with
 * a fresh access token. By the time the HTTP server accepts traffic,
 * every connected integration is callable from chat again.
 *
 * Safety: each per-integration call is wrapped in try/catch so a single
 * failed re-register (e.g. expired refresh token, deleted account, network
 * blip) doesn't block the others or crash boot.
 */

import { personsCol } from '../db/mongo.js';
import { tenantIdFromInternal, type TenantId } from '../types/branded.js';
import { readTenantMcporterConfig } from './mcp.js';

import * as gmailAgent   from '../../agents/gmail/graph.js';
import * as outlookAgent from '../../agents/outlook/graph.js';
import * as gcalAgent    from '../../agents/google-calendar/graph.js';
import * as gdriveAgent  from '../../agents/google-drive/graph.js';
import * as holdedAgent  from '../../agents/holded/graph.js';
import * as toastAgent   from '../../agents/toast/graph.js';
import * as glopAgent    from '../../agents/glop/graph.js';
import { loadCredentials } from '../integration-credentials.js';

/**
 * Re-register MCP servers for one tenant. Skips integrations whose entry
 * is already present and current — no need to re-OAuth on a warm container.
 *
 * Returns counts the boot logger can summarise.
 */
async function rereinstallForTenant(tenantId: TenantId, integrationIds: string[]): Promise<{ ok: number; skipped: number; failed: number }> {
  const cfg = await readTenantMcporterConfig(tenantId).catch(() => ({ mcpServers: {} as Record<string, unknown> }));
  const have = new Set(Object.keys(cfg.mcpServers ?? {}));
  let ok = 0, skipped = 0, failed = 0;

  for (const id of integrationIds) {
    try {
      switch (id) {
        // OAuth-reusing agents: just re-fetch the token from the existing
        // EmailAccount + OAuthToken pair and rewrite mcporter env. No
        // user interaction.
        case 'gmail': {
          if (have.has('gmail')) { skipped += 1; break; }
          const r = await gmailAgent.invokeConnect(tenantId);
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        case 'outlook': {
          if (have.has('outlook')) { skipped += 1; break; }
          const r = await outlookAgent.invokeConnect(tenantId);
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        case 'google_calendar': {
          if (have.has('google_calendar')) { skipped += 1; break; }
          const r = await gcalAgent.invokeConnect(tenantId);
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        case 'google_drive': {
          if (have.has('google_drive')) { skipped += 1; break; }
          const r = await gdriveAgent.invokeConnect(tenantId);
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        // API-key agents: pull stored credentials, replay invokeConnect.
        // Cred decrypt failures fall through to the catch below.
        case 'holded': {
          if (have.has('holded')) { skipped += 1; break; }
          const creds = await loadCredentials(tenantId, 'holded');
          if (!creds?.apiKey) { failed += 1; break; }
          const r = await holdedAgent.invokeConnect(tenantId, creds.apiKey);
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        case 'toast': {
          if (have.has('toast')) { skipped += 1; break; }
          const creds = await loadCredentials(tenantId, 'toast');
          if (!creds?.clientId || !creds?.clientSecret || !creds?.restaurantGuid) { failed += 1; break; }
          const r = await toastAgent.invokeConnect(tenantId, {
            clientId:       creds.clientId,
            clientSecret:   creds.clientSecret,
            restaurantGuid: creds.restaurantGuid,
          });
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        case 'glop': {
          if (have.has('glop')) { skipped += 1; break; }
          const creds = await loadCredentials(tenantId, 'glop');
          if (!creds?.clientId || !creds?.clientSecret) { failed += 1; break; }
          const r = await glopAgent.invokeConnect(tenantId, creds.clientId, creds.clientSecret);
          if (r.status === 'connected') ok += 1; else failed += 1;
          break;
        }
        // stripe runs against mcp.stripe.com (HTTP, not stdio) and its
        // OAuth tokens live in mcporter.json directly — there's no
        // refresh-from-credentials path here. Skip; the user re-OAuths
        // if needed.
        case 'stripe':
          skipped += 1;
          break;
        default:
          // Unknown / no MCP server (e.g. partner-only providers)
          skipped += 1;
      }
    } catch (err: any) {
      console.warn(`[reregister] tenant=${tenantId} integration=${id} FAILED: ${err?.message ?? err}`);
      failed += 1;
    }
  }
  return { ok, skipped, failed };
}

/**
 * Boot entry-point. Walks every tenant in `persons`, reads their
 * connectedIntegrations, and reconciles MCP server registrations.
 * Logs a single summary line per tenant.
 */
export async function reregisterMcpServersForAllTenants(): Promise<void> {
  const col = await personsCol();
  const tenants = await col
    .find({}, { projection: { tenantId: 1, connectedIntegrations: 1 } })
    .toArray();
  if (tenants.length === 0) return;

  let totalOk = 0, totalSkipped = 0, totalFailed = 0;
  for (const t of tenants) {
    if (!t.tenantId) continue;
    const ids = Array.isArray((t as any).connectedIntegrations) ? (t as any).connectedIntegrations as string[] : [];
    if (ids.length === 0) continue;
    const r = await rereinstallForTenant(tenantIdFromInternal(t.tenantId), ids);
    totalOk += r.ok; totalSkipped += r.skipped; totalFailed += r.failed;
    if (r.ok > 0 || r.failed > 0) {
      console.log(`[reregister] tenant=${t.tenantId}: ok=${r.ok} skipped=${r.skipped} failed=${r.failed}`);
    }
  }
  console.log(`[reregister] complete — ok=${totalOk} skipped=${totalSkipped} failed=${totalFailed} across ${tenants.length} tenant(s)`);
}
