/**
 * Canonical WhatsApp message shape.
 *
 * Mirrors the EmailAccount/Email pattern: one row per message in the
 * per-tenant `whatsapp_messages` collection, indexed by chatId +
 * sentAt. The graph keeps a thin :WhatsAppMessage node with a vector
 * embedding for semantic recall (voyage-3-lite — comms category per
 * src/core/embeddings/policy.ts).
 *
 * Travis 2026-05-12 directive: "messages get logged into a whatsapp
 * table in the user database." This is that table.
 */

export interface CanonicalWhatsAppMessage {
  // ── Identity ─────────────────────────────────────────────────────────────
  /** WhatsApp wamid for inbound/outbound logged messages; locally-minted UUID
   *  for messages created by the platform before WhatsApp echoes a wamid. */
  messageId: string;
  /** Stable conversation key — typically the customer's phone number in
   *  E.164 (e.g. "+34611223344"). Used to thread a chat. */
  chatId:    string;

  // ── Direction ────────────────────────────────────────────────────────────
  /** 'inbound' = customer → us; 'outbound' = us → customer. */
  direction: 'inbound' | 'outbound';

  // ── Parties ──────────────────────────────────────────────────────────────
  /** Sender phone in E.164. For inbound, this is the customer. For outbound,
   *  this is our connected WhatsApp Business phone. */
  fromPhone: string;
  /** Recipient phone in E.164. Inverse of fromPhone. */
  toPhone:   string;
  /** Customer-supplied display name from WhatsApp profile, if available. */
  contactName: string | null;

  // ── Content ──────────────────────────────────────────────────────────────
  /** Free-text message body. For template / interactive / media messages
   *  this is the rendered text representation. */
  body:      string;
  /** Original WhatsApp message type — text, image, audio, document,
   *  template, interactive, etc. Used for fidelity when we need it. */
  type:      'text' | 'image' | 'audio' | 'video' | 'document' | 'sticker' | 'location' | 'contacts' | 'template' | 'interactive' | 'unknown';
  /** Media URL or document name, when type !== 'text'. Null for text. */
  mediaRef:  string | null;

  // ── Timing ───────────────────────────────────────────────────────────────
  sentAt:    Date;
  /** When delivery / read receipts arrived. Null until WhatsApp confirms. */
  deliveredAt: Date | null;
  readAt:    Date | null;

  // ── Status ───────────────────────────────────────────────────────────────
  /** WhatsApp delivery state. 'sent' is the local-create state; the webhook
   *  upgrades it to delivered/read/failed. */
  status:    'sent' | 'delivered' | 'read' | 'failed' | 'received';
  /** Error code from Meta when status='failed', else null. */
  errorCode: string | null;
}

/** Thin graph projection — only what the chat agent + RAG path needs. */
export type WhatsAppGraphNode = Pick<
  CanonicalWhatsAppMessage,
  'messageId' | 'chatId' | 'direction' | 'sentAt' | 'status' | 'contactName'
>;
