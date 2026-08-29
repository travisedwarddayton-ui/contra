/**
 * Generic Composio connector — one managed-OAuth path for every Composio-backed
 * integration (Gmail, Google Calendar, Outlook). No GOOGLE_CLIENT_ID /
 * MICROSOFT_CLIENT_ID, no app verification: Composio is the verified app.
 *
 * Flow (per integration id, user_id = tenantId):
 *   /api/integrations/:id/connect  → composioConnectLink() → one-click sign-in
 *   Composio redirect → /api/integrations/:id/composio/callback
 *        → finalizeComposioIntegration(): connectIntegration + addConnectedIntegration
 *          + provisionAgents (surfaces the integration's agent)
 *
 * Per-tenant + idempotent (connect/provision are upserts).
 */

import { connectIntegration } from '../registry.js';
import { addConnectedIntegration, getTenant } from '../../core/tenant.js';
import { provisionAgents } from '../../agents/provisioner.js';

const BASE = 'https://backend.composio.dev/api/v3';
const KEY = () => process.env.COMPOSIO_API_KEY ?? '';

// Contra integrationId → { Composio toolkit slug, env var holding its auth config id }
const TOOLKITS: Record<string, { slug: string; authConfigEnv: string }> = {
  gmail:           { slug: 'gmail',          authConfigEnv: 'COMPOSIO_GMAIL_AUTH_CONFIG' },
  google_calendar: { slug: 'googlecalendar', authConfigEnv: 'COMPOSIO_GCAL_AUTH_CONFIG' },
  outlook:         { slug: 'outlook',        authConfigEnv: 'COMPOSIO_OUTLOOK_AUTH_CONFIG' },
};

export function composioSupports(integrationId: string): boolean {
  const t = TOOLKITS[integrationId];
  return Boolean(KEY() && t && process.env[t.authConfigEnv]);
}

async function call<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'x-api-key': KEY(), 'Content-Type': 'application/json' },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: any; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`composio ${path} ${res.status}: ${text.slice(0, 300)}`);
  return json as T;
}

/** One-click sign-in link for this integration + tenant, returning to callbackUrl. */
export async function composioConnectLink(integrationId: string, userId: string, callbackUrl: string): Promise<string> {
  const t = TOOLKITS[integrationId];
  if (!t) throw new Error(`composio: no toolkit for ${integrationId}`);
  const d = await call('/connected_accounts/link', {
    method: 'POST',
    body: { auth_config_id: process.env[t.authConfigEnv], user_id: userId, callback_url: callbackUrl },
  });
  const url = d.redirect_url ?? d.redirectUrl;
  if (!url) throw new Error('composio: no redirect_url returned');
  return url;
}

export async function composioConnectionActive(integrationId: string, userId: string): Promise<boolean> {
  const t = TOOLKITS[integrationId];
  if (!t) return false;
  const d = await call(`/connected_accounts?user_ids=${encodeURIComponent(userId)}&toolkit_slugs=${t.slug}`);
  const items = d.items ?? (Array.isArray(d) ? d : []);
  return items.some((c: any) => c.status === 'ACTIVE');
}

/** After authorization: mark connected + provision the integration's agent. */
export async function finalizeComposioIntegration(
  integrationId: string,
  tenantId: string,
): Promise<{ ok: boolean; reason?: string }> {
  if (!composioSupports(integrationId)) return { ok: false, reason: 'not a composio integration' };
  if (!(await composioConnectionActive(integrationId, tenantId))) {
    return { ok: false, reason: 'connection not active yet' };
  }
  await connectIntegration(tenantId, integrationId, {});
  await addConnectedIntegration(tenantId, integrationId);
  const tenant = await getTenant(tenantId);
  if (tenant) await provisionAgents(tenant);
  return { ok: true };
}
