/**
 * Canonical Email schema
 * Source systems: Gmail, Outlook
 *
 * MongoDB:  emails collection       — full record including body + attachments
 * FalkorDB: :Email node              — thin record + embedding (no body)
 * FK:       messageId (provider ID) — same value in both stores
 *
 * Travis 2026-05-15 — engineered ingest pipeline. Bodies and attachments
 * are fetched in full at refresh time. The CanonicalEmail.attachments
 * array carries extracted text per attachment so the intent extractor,
 * cross-link γ, and any future RAG retrieval can see the same content
 * a human would see when opening the email.
 */

/**
 * Per-attachment record. Extracted text is parser-specific:
 *   • PDF  → pdf-parse output
 *   • ICS  → SUMMARY + DTSTART + DTEND + DESCRIPTION lines
 *   • text → raw decoded bytes (UTF-8)
 *   • HTML → tag-stripped plain text
 *   • unsupported (images, docx, etc.) → empty text, parseStatus='unsupported'
 *
 * Attachment bytes themselves are NOT persisted. We only keep the
 * extracted text — Mongo would balloon and the original is in Gmail.
 */
export interface CanonicalAttachment {
  /** Provider attachment id (Gmail: attachmentId, Outlook: id). */
  attachmentId: string;
  filename:     string;
  mimeType:     string;
  sizeBytes:    number;
  /** Extracted text. Empty when parseStatus !== 'extracted'. */
  extractedText: string;
  parseStatus:   'extracted' | 'unsupported' | 'parse_error' | 'too_large';
  /** Set when parseStatus === 'parse_error'. */
  parseError:    string | null;
}

/** Hard ceiling on per-attachment bytes we fetch. PDFs over this are
 *  marked 'too_large' and skipped. Keeps refresh-tick cost bounded. */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;  // 5 MB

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
  bodyText: string;           // FULL plain-text version. Travis 2026-05-15 —
                              // no longer the 200-char snippet. The refresh
                              // pipeline now fetches format:'full' and
                              // decodes both text/plain and text/html parts.
  bodyHtml: string | null;    // HTML version if available (stored in Mongo only)
  snippet: string;            // short preview (≤ 200 chars) — still useful
                              // for list views; kept separate from bodyText.

  // ── Attachments ─────────────────────────────────────────────────────────
  /** Empty array when no attachments. Always present (never undefined)
   *  so downstream code can iterate without null-checks. */
  attachments: CanonicalAttachment[];
  /** Concatenated extracted text from all attachments, separated by
   *  filename headers. Pre-built so the LLM prompt can include it
   *  without re-walking the array. Empty when no attachments parsed. */
  attachmentsText: string;

  // ── Embedding ──────────────────────────────────────────────────────────
  /** voyage-3-lite (512-dim) vector built from subject + body +
   *  attachmentsText. Persisted to FalkorDB :Email node as the
   *  `embedding` property and to Mongo for retrieval. Null while
   *  ingest is in flight or when the embedding call failed. */
  embedding: number[] | null;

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
