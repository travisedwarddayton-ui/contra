/**
 * Composio Gmail connect/finalize — the bridge into Contra's existing add-inbox
 * flow. When Composio is configured, "Add Gmail inbox" uses this instead of the
 * Google OAuth path (which needs GOOGLE_CLIENT_ID + app verification).
 *
 *   add-inbox button → /api/accounts/gmail/add  → composioAddInboxLink()  → Google sign-in
 *   Composio callback → /api/accounts/gmail/composio/callback → finalizeComposioInbox()
 *        → upsert :EmailAccount (Composio holds the OAuth token, so no OAuthToken row)
 *        → fire the gmail ingestion LangGraph
 *
 * Idempotent: EmailAccount + registry keyed by address (upsert); ingestion graph
 * dedups by messageId. Per-tenant (user_id = tenantId).
 */

import { v4 as uuidv4 } from 'uuid';
import type { TenantId } from '../../core/types/branded.js';
import { emailAccountsCol } from '../../core/db/mongo.js';
import { registerAddress } from '../../core/email-accounts.js';
import { addConnectedIntegration, getTenant } from '../../core/tenant.js';
import { connectIntegration } from '../../integrations/registry.js';
import { provisionAgents } from '../provisioner.js';
import * as composio from './composio.js';
import { invokeGmailIngestion } from './ingestion-graph.js';

export const composioEnabled = () => composio.GMAIL_CONFIGURED();

/** Generate the one-click Google sign-in link, returning to `callbackUrl`. */
export function composioAddInboxLink(tenantId: string, callbackUrl: string): Promise<string> {
  return composio.connectLink(tenantId, callbackUrl);
}

export interface FinalizeResult { ok: boolean; address?: string; persisted?: number; reason?: string }

/** After the user authorizes: upsert the inbox + fire ingestion. */
export async function finalizeComposioInbox(tenantId: TenantId): Promise<FinalizeResult> {
  const userId = String(tenantId);
  const conn = await composio.connectionStatus(userId);
  if (!conn.connected) return { ok: false, reason: 'connection not active yet' };

  const address = await composio.getProfileEmail(userId);
  if (!address) return { ok: false, reason: 'could not read gmail address' };

  // Upsert EmailAccount (idempotent by address). No OAuthToken row — Composio
  // is the token custodian for this provider.
  const col = await emailAccountsCol(tenantId);
  const existing = await col.findOne({ address });
  const accountId = existing?.accountId ?? uuidv4();
  await col.updateOne(
    { address },
    {
      $set: {
        tenantId: userId, accountId, address, provider: 'gmail',
        isConnected: true, lastSyncAt: null,
      },
      $setOnInsert: { connectedAt: new Date() },
    },
    { upsert: true },
  );
  await registerAddress(address, userId, accountId, 'gmail');

  // Mark gmail connected + (re)provision agents — this is what surfaces the
  // 'Email' agent (and master/insights) in /api/agents so the user can chat.
  await connectIntegration(userId, 'gmail', {});
  await addConnectedIntegration(userId, 'gmail');
  const tenant = await getTenant(userId);
  if (tenant) await provisionAgents(tenant);

  const r = await invokeGmailIngestion(tenantId, { maxResults: 25 });
  return { ok: true, address, persisted: r.persisted };
}
