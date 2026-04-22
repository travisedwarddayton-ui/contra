/**
 * Canonical Email schema
 * Source systems: Gmail, Outlook
 *
 * MongoDB:  emails collection       — full record including body
 * FalkorDB: Email node              — thin record + embedding (no body)
 * FK:       messageId (provider ID) — same value in both stores
 */

export interface CanonicalEmail {
  // ── Identity ───────────────────────────────────────────────────────────────
  messageId: string;          // PK — provider message ID (Gmail: id, Outlook: id)
  accountId: string;          // FK → EmailAccount.accountId
  threadId: string | null;    // conversation grouping (Gmail: threadId, Outlook: conversationId)
  source: 'gmail' | 'outlook';

  // ── Envelope ───────────────────────────────────────────────────────────────
  subject: string;
  fromAddress: string;
  fromName: string | null;
  toAddresses: string[];
  ccAddresses: string[];
  bccAddresses: string[];
  replyToAddress: string | null;

  // ── Content ────────────────────────────────────────────────────────────────
  bodyText: string;           // plain-text version (always populated)
  bodyHtml: string | null;    // HTML version if available (stored in Mongo only)
  snippet: string;            // short preview (≤ 200 chars)

  // ── Metadata ───────────────────────────────────────────────────────────────
  receivedAt: Date;
  sentAt: Date | null;
  isRead: boolean;
  isStarred: boolean;
  isDraft: boolean;
  hasAttachments: boolean;
  attachmentCount: number;
  labels: string[];           // Gmail labels or Outlook folder names
  importance: 'low' | 'normal' | 'high';
  sizeBytes: number | null;
}

/**
 * Canonical Contact
 * Derived from email envelopes — not fetched directly from any API.
 * FK: address (email address is the natural PK)
 */
export interface CanonicalContact {
  address: string;            // PK — email address
  name: string | null;        // display name (last seen wins)
  domain: string;             // derived: address.split('@')[1]
  firstSeenAt: Date;
  lastSeenAt: Date;
  messageCount: number;       // how many emails involve this contact
  source: 'gmail' | 'outlook';
}

/**
 * Thin FalkorDB Email node — omits body, html, attachments (stay in Mongo)
 * Populated at ingest time; embedding generated from subject + snippet + metadata
 */
export type EmailGraphNode = Pick<
  CanonicalEmail,
  | 'messageId'
  | 'accountId'
  | 'threadId'
  | 'subject'
  | 'snippet'
  | 'fromAddress'
  | 'fromName'
  | 'toAddresses'
  | 'receivedAt'
  | 'isRead'
  | 'isStarred'
  | 'hasAttachments'
  | 'labels'
  | 'importance'
  | 'source'
>;
