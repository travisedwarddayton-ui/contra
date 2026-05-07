/**
 * OpenClaw bridge — Contra ↔ OpenClaw channel adapter.
 *
 * Per ADR 0001 rev-4, OpenClaw runs unmodified as a channel-only adapter.
 * Inbound channel messages (WhatsApp/Slack/iMessage/etc.) are received by
 * a single `contra-bridge` stub agent that webhooks Contra; outbound is
 * Contra POSTing to OpenClaw's delivery API.
 *
 * This module owns:
 *   - Outbound: typed `deliverMessage()` POST to OpenClaw
 *   - Inbound shape:  `ContraInboundMessage` — what we expect on the webhook
 *   - Channel-binding lookup: channelAccount → tenantId via `tenant_channels`
 *   - Tenant binding helpers (used by the wizard when a tenant adds a channel)
 *
 * tenant_channels collection lives in the SYSTEM DB because the lookup is
 * cross-tenant: an inbound Slack message has no tenantId attached, only a
 * channel + account address; we resolve to tenantId here, then every
 * subsequent operation goes through the per-tenant boundary.
 */

import { tenantChannelsCol } from '../db/mongo.js';
import { tenantIdFromInternal, type TenantId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// Channel kinds we support today (extend as OpenClaw extensions are wired)
// ---------------------------------------------------------------------------

export type ChannelKind = 'slack' | 'whatsapp' | 'imessage' | 'telegram' | 'discord';

// ---------------------------------------------------------------------------
// Inbound — shape Contra expects from OpenClaw's contra-bridge stub agent
// ---------------------------------------------------------------------------

export interface ContraInboundMessage {
  /** Channel kind. */
  channel:        ChannelKind;
  /**
   * Channel-specific account address that uniquely identifies the destination
   * the message was sent to. For Slack: 'T<team>:C<channel>' or 'T<team>:U<user>'.
   * For WhatsApp: the WABA phone number. Whatever shape OpenClaw produces, we
   * treat it as opaque and look up tenantId by exact match.
   */
  channelAccount: string;
  /** Sender identity within that channel (slack user id, phone number, etc). */
  fromIdentity:   string;
  /** Plain-text body. */
  body:           string;
  /** Optional thread / conversation id within the channel. */
  threadId?:      string;
  /** Provider message id for idempotency. */
  messageId?:     string;
  /** ISO timestamp from the channel. */
  receivedAt?:    string;
  /** Attachments (file URLs, image hashes, etc.) — opaque to Contra. */
  attachments?:   Array<{ url: string; mimeType?: string }>;
}

// ---------------------------------------------------------------------------
// Outbound — what we POST to OpenClaw's delivery API
// ---------------------------------------------------------------------------

export interface DeliverMessageParams {
  channel:        ChannelKind;
  /** Where to send it (slack channel id / phone number / etc). */
  to:             string;
  body:           string;
  threadId?:      string;
  attachments?:   Array<{ url: string; mimeType?: string }>;
}

const OPENCLAW_GATEWAY_URL = process.env.OPENCLAW_GATEWAY_URL || 'http://192.168.1.22:18799';
const OPENCLAW_TOKEN       = process.env.OPENCLAW_TOKEN; // optional bearer

export async function deliverMessage(p: DeliverMessageParams): Promise<{ ok: true; messageId?: string } | { ok: false; error: string }> {
  const url = `${OPENCLAW_GATEWAY_URL}/api/messages`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(OPENCLAW_TOKEN ? { 'authorization': `Bearer ${OPENCLAW_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        provider: p.channel,
        to:       p.to,
        content:  p.body,
        ...(p.threadId    ? { threadId:    p.threadId }    : {}),
        ...(p.attachments ? { attachments: p.attachments } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `OpenClaw delivery returned ${res.status}: ${text.slice(0, 200)}` };
    }
    const data = await res.json().catch(() => ({} as any));
    return { ok: true, messageId: data?.messageId };
  } catch (err: any) {
    return { ok: false, error: `OpenClaw unreachable at ${OPENCLAW_GATEWAY_URL}: ${err?.message ?? err}` };
  }
}

// ---------------------------------------------------------------------------
// Channel binding: tenant ↔ channelAccount
// ---------------------------------------------------------------------------

export interface TenantChannelBinding {
  tenantId:        string;
  channel:         ChannelKind;
  /** What inbound webhooks are addressed to (uniquely identifies the binding). */
  channelAccount:  string;
  /** Default outbound destination. For Slack, the channel id; for WhatsApp, the
   *  user's phone number we send Cards to. */
  defaultRecipient?: string;
  verifiedAt:      Date;
  active:          boolean;
}

/**
 * Resolve an inbound channel address to a tenantId. Returns null if no tenant
 * has bound this address — the inbound webhook should reject the message in
 * that case (no implicit tenant assignment).
 */
export async function resolveTenantForChannel(
  channel: ChannelKind,
  channelAccount: string,
): Promise<TenantId | null> {
  const col = await tenantChannelsCol();
  const row = await col.findOne({ channel, channelAccount, active: true });
  if (!row?.tenantId) return null;
  return tenantIdFromInternal(String(row.tenantId));
}

/**
 * Bind a channelAccount to a tenant. Idempotent on (channel, channelAccount).
 */
export async function bindTenantChannel(p: {
  tenantId:         TenantId;
  channel:          ChannelKind;
  channelAccount:   string;
  defaultRecipient?: string;
}): Promise<void> {
  const col = await tenantChannelsCol();
  await col.updateOne(
    { channel: p.channel, channelAccount: p.channelAccount },
    {
      $set: {
        tenantId:         p.tenantId,
        channel:          p.channel,
        channelAccount:   p.channelAccount,
        defaultRecipient: p.defaultRecipient ?? null,
        verifiedAt:       new Date(),
        active:           true,
      },
    },
    { upsert: true },
  );
}

/**
 * Unbind — used on disconnect or rebinding to a different tenant.
 */
export async function unbindTenantChannel(channel: ChannelKind, channelAccount: string): Promise<void> {
  const col = await tenantChannelsCol();
  await col.updateOne(
    { channel, channelAccount },
    { $set: { active: false, deactivatedAt: new Date() } },
  );
}

/**
 * List a tenant's bound channels — used by the cashflow agent's deliver node
 * to find any channels to broadcast Cards to, and by the wizard to display
 * what's connected.
 */
export async function listTenantChannels(tenantId: TenantId): Promise<TenantChannelBinding[]> {
  const col = await tenantChannelsCol();
  const rows = await col.find({ tenantId, active: true }).toArray();
  return rows.map(r => ({
    tenantId:         String(r.tenantId),
    channel:          r.channel as ChannelKind,
    channelAccount:   String(r.channelAccount),
    defaultRecipient: r.defaultRecipient ?? undefined,
    verifiedAt:       r.verifiedAt instanceof Date ? r.verifiedAt : new Date(r.verifiedAt),
    active:           Boolean(r.active),
  }));
}
