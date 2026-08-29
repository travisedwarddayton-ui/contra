/**
 * Pure mapper: raw Composio Gmail message → CanonicalEmail.
 *
 * No IO, no side effects — deterministic and unit-testable. The ingestion
 * graph calls this between fetch and persist. Attachment *text extraction*
 * is a separate enrichment step (needs GMAIL_GET_ATTACHMENT per file); v1
 * carries attachment metadata and leaves attachmentsText empty.
 */

import type { CanonicalEmail } from '../../core/canonical/email.js';
import type { RawGmailMessage } from './composio.js';

/** "Display Name <email@x.com>" → { name, address }. Tolerant of bare addresses. */
function parseAddress(raw: string | undefined | null): { name: string | null; address: string } {
  const s = (raw ?? '').trim();
  const m = s.match(/^(.*?)\s*<([^>]+)>$/);
  if (m) return { name: m[1].replace(/^"|"$/g, '').trim() || null, address: m[2].trim().toLowerCase() };
  return { name: null, address: s.toLowerCase() };
}

function parseList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((r) => parseAddress(String(r)).address).filter(Boolean);
  if (typeof raw === 'string') return raw.split(/[,;]/).map((p) => parseAddress(p).address).filter(Boolean);
  return [];
}

function toDate(raw: unknown): Date {
  if (typeof raw === 'number') return new Date(raw > 1e12 ? raw : raw * 1000);
  if (typeof raw === 'string') { const d = new Date(raw); if (!isNaN(+d)) return d; }
  return new Date(0);
}

export function toCanonicalEmail(m: RawGmailMessage, accountId: string): CanonicalEmail | null {
  const messageId = String(m.messageId ?? m.message_id ?? m.id ?? '').trim();
  if (!messageId) return null;

  const from = parseAddress(m.sender ?? m.from ?? m.payload?.from);
  const bodyText = String(m.messageText ?? m.preview?.body ?? m.snippet ?? m.body ?? '').trim();
  const labels = Array.isArray(m.labelIds) ? m.labelIds.map(String)
               : Array.isArray(m.labels) ? m.labels.map(String) : [];
  const attachmentsRaw: any[] = Array.isArray(m.attachmentList) ? m.attachmentList
                              : Array.isArray(m.attachments) ? m.attachments : [];
  const attachments: CanonicalEmail['attachments'] = attachmentsRaw.map((a) => ({
    attachmentId: String(a.attachmentId ?? a.attachment_id ?? a.id ?? ''),
    filename: String(a.filename ?? a.name ?? 'attachment'),
    mimeType: String(a.mimeType ?? a.mime_type ?? 'application/octet-stream'),
    sizeBytes: typeof a.size === 'number' ? a.size : (typeof a.sizeBytes === 'number' ? a.sizeBytes : 0),
    extractedText: '',
    parseStatus: 'unsupported',
    parseError: null,
  }));
  const receivedAt = toDate(m.messageTimestamp ?? m.internalDate ?? m.date);

  return {
    messageId,
    accountId,
    threadId: m.threadId ?? m.thread_id ?? null,
    source: 'gmail',
    subject: String(m.subject ?? '(no subject)'),
    fromAddress: from.address,
    fromName: from.name,
    toAddresses: parseList(m.to ?? m.recipients ?? m.payload?.to),
    ccAddresses: parseList(m.cc),
    bccAddresses: parseList(m.bcc),
    replyToAddress: m.replyTo ? parseAddress(m.replyTo).address : null,
    bodyText,
    bodyHtml: m.html ?? m.bodyHtml ?? null,
    snippet: String(m.snippet ?? bodyText).slice(0, 200),
    attachments,
    attachmentsText: '',
    embedding: null,                       // set by the graph's embed node
    receivedAt,
    sentAt: receivedAt,
    isRead: !labels.includes('UNREAD'),
    isStarred: labels.includes('STARRED'),
    isDraft: labels.includes('DRAFT'),
    hasAttachments: attachments.length > 0,
    attachmentCount: attachments.length,
    labels,
    importance: 'normal',
    sizeBytes: typeof m.sizeEstimate === 'number' ? m.sizeEstimate : null,
  };
}

export function mapMessages(raw: RawGmailMessage[], accountId: string): CanonicalEmail[] {
  return raw.map((m) => toCanonicalEmail(m, accountId)).filter((e): e is CanonicalEmail => e !== null);
}
