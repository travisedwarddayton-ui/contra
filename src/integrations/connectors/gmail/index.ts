/**
 * Gmail connector — initial sync
 * Fetches the last 100 messages, transforms to CanonicalEmail, writes to
 * MongoDB (emails collection) and FalkorDB (Email + Contact nodes).
 *
 * Graph built:
 *   (EmailAccount)-[:RECEIVED]->(Email)-[:FROM]->(Contact)
 *                                      -[:TO]-->(Contact)
 */

import { emailsCol } from '../../../core/db/mongo.js';
import { graphWrite } from '../../../core/db/graph.js';
import { getValidAccessToken } from '../../../core/oauth-refresh.js';
import { ingestBatch, type CypherOp } from '../../../core/ingest/writer.js';
import type { CanonicalEmail } from '../../../core/canonical/email.js';

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

// ---------------------------------------------------------------------------
// API helpers — auto-refresh on expiry, one-shot retry on unexpected 401
// ---------------------------------------------------------------------------

async function gmailGet(tenantId: string, accountId: string, path: string): Promise<any> {
  return gmailCall(tenantId, accountId, path, { method: 'GET' });
}

async function gmailPost(
  tenantId: string,
  accountId: string,
  path: string,
  body: unknown,
): Promise<any> {
  return gmailCall(tenantId, accountId, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function gmailCall(
  tenantId: string,
  accountId: string,
  path: string,
  init: RequestInit,
  _retried = false,
): Promise<any> {
  const accessToken = await getValidAccessToken(tenantId, accountId);
  const res = await fetch(`${GMAIL_BASE}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (res.status === 401 && !_retried) {
    // Token was valid per our clock but rejected — force refresh + retry once.
    await getValidAccessToken(tenantId, accountId, true);
    return gmailCall(tenantId, accountId, path, init, true);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Gmail API ${res.status} on ${path}: ${txt.slice(0, 300)}`);
  }
  return res.json();
}

function parseHeader(headers: Array<{ name: string; value: string }>, name: string): string {
  return headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}

function parseAddresses(raw: string): string[] {
  if (!raw) return [];
  return raw.split(',').map(a => {
    const m = a.match(/<([^>]+)>/);
    return (m ? m[1] : a).trim().toLowerCase();
  }).filter(Boolean);
}

function parseNameAndAddress(raw: string): { name: string | null; address: string } {
  const m = raw.match(/^(.*?)\s*<([^>]+)>/);
  if (m) return { name: m[1].trim() || null, address: m[2].trim().toLowerCase() };
  return { name: null, address: raw.trim().toLowerCase() };
}

function decodeBase64(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
}

function extractBody(payload: any): { text: string; html: string | null } {
  if (!payload) return { text: '', html: null };

  const parts: any[] = payload.parts ?? [payload];
  let text: string = '';
  let html: string | null = null;

  function walk(part: any) {
    if (part.mimeType === 'text/plain' && part.body?.data) {
      text += decodeBase64(part.body.data);
    } else if (part.mimeType === 'text/html' && part.body?.data) {
      html = decodeBase64(part.body.data);
    } else if (part.parts) {
      part.parts.forEach(walk);
    }
  }
  parts.forEach(walk);

  // Strip HTML → readable plain text fallback
  if (!text && html !== null) {
    text = (html as string)
      .replace(/<style[\s\S]*?<\/style>/gi, '')   // drop CSS blocks
      .replace(/<script[\s\S]*?<\/script>/gi, '')  // drop script blocks
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<[^>]+>/g, '')                     // strip remaining tags
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return { text, html };
}

// ---------------------------------------------------------------------------
// Transform raw Gmail message → CanonicalEmail
// ---------------------------------------------------------------------------

function transformMessage(raw: any, accountId: string): CanonicalEmail {
  const headers = raw.payload?.headers ?? [];
  const fromRaw = parseHeader(headers, 'from');
  const { name: fromName, address: fromAddress } = parseNameAndAddress(fromRaw);
  const toRaw  = parseHeader(headers, 'to');
  const ccRaw  = parseHeader(headers, 'cc');
  const bccRaw = parseHeader(headers, 'bcc');
  const subject = parseHeader(headers, 'subject') || '(no subject)';
  const dateRaw = parseHeader(headers, 'date');
  const { text: bodyText, html: bodyHtml } = extractBody(raw.payload);
  const snippet = (raw.snippet ?? '').slice(0, 200);
  const labelIds: string[] = raw.labelIds ?? [];
  const receivedAt = raw.internalDate
    ? new Date(parseInt(raw.internalDate, 10))
    : (dateRaw ? new Date(dateRaw) : new Date());

  return {
    messageId:       raw.id,
    accountId,
    threadId:        raw.threadId ?? null,
    source:          'gmail',
    subject,
    fromAddress,
    fromName,
    toAddresses:     parseAddresses(toRaw),
    ccAddresses:     parseAddresses(ccRaw),
    bccAddresses:    parseAddresses(bccRaw),
    replyToAddress:  null,
    bodyText,
    bodyHtml,
    snippet,
    receivedAt,
    sentAt:          dateRaw ? new Date(dateRaw) : null,
    isRead:          !labelIds.includes('UNREAD'),
    isStarred:       labelIds.includes('STARRED'),
    isDraft:         labelIds.includes('DRAFT'),
    hasAttachments:  (raw.payload?.parts ?? []).some((p: any) => p.filename),
    attachmentCount: (raw.payload?.parts ?? []).filter((p: any) => p.filename).length,
    labels:          labelIds,
    importance:      labelIds.includes('IMPORTANT') ? 'high' : 'normal',
    sizeBytes:       raw.sizeEstimate ?? null,
  };
}

// ---------------------------------------------------------------------------
// FalkorDB relationship builder
// ---------------------------------------------------------------------------

function emailRelationships(email: CanonicalEmail): CypherOp[] {
  const ops: CypherOp[] = [];

  // EmailAccount → Email
  ops.push({
    cypher: `MATCH (a:EmailAccount {accountId: $accountId}), (e:Email {messageId: $messageId})
             MERGE (a)-[:RECEIVED]->(e)`,
    params: { accountId: email.accountId, messageId: email.messageId },
  });

  // Upsert from-Contact + Email → Contact relationship
  if (email.fromAddress) {
    const domain = email.fromAddress.split('@')[1] ?? '';
    ops.push({
      cypher: `MERGE (c:Contact {address: $address})
               SET c.name = coalesce($name, c.name), c.domain = $domain, c.lastSeenAt = $ts
               WITH c
               MATCH (e:Email {messageId: $messageId})
               MERGE (e)-[:FROM]->(c)`,
      params: {
        address:   email.fromAddress,
        name:      email.fromName,
        domain,
        ts:        email.receivedAt.toISOString(),
        messageId: email.messageId,
      },
    });
  }

  // Email → TO contacts (first 5 to keep graph tight)
  for (const addr of email.toAddresses.slice(0, 5)) {
    const domain = addr.split('@')[1] ?? '';
    ops.push({
      cypher: `MERGE (c:Contact {address: $address})
               SET c.domain = $domain, c.lastSeenAt = $ts
               WITH c
               MATCH (e:Email {messageId: $messageId})
               MERGE (e)-[:TO]->(c)`,
      params: { address: addr, domain, ts: email.receivedAt.toISOString(), messageId: email.messageId },
    });
  }

  return ops;
}

// ---------------------------------------------------------------------------
// Embedding text
// ---------------------------------------------------------------------------

function emailEmbeddingText(email: CanonicalEmail): string {
  return [
    `Subject: ${email.subject}`,
    `From: ${email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress}`,
    `Date: ${email.receivedAt.toISOString().slice(0, 10)}`,
    email.labels.length ? `Labels: ${email.labels.join(', ')}` : null,
    email.importance !== 'normal' ? `Importance: ${email.importance}` : null,
    `Preview: ${email.snippet}`,
  ].filter(Boolean).join(' | ');
}

// ---------------------------------------------------------------------------
// Thin FalkorDB node (no body, no html)
// ---------------------------------------------------------------------------

function emailGraphNode(email: CanonicalEmail): Record<string, any> {
  return {
    messageId:      email.messageId,
    accountId:      email.accountId,
    threadId:       email.threadId,
    subject:        email.subject,
    snippet:        email.snippet,
    fromAddress:    email.fromAddress,
    fromName:       email.fromName,
    toAddresses:    email.toAddresses,
    receivedAt:     email.receivedAt.toISOString(),
    isRead:         email.isRead,
    isStarred:      email.isStarred,
    hasAttachments: email.hasAttachments,
    labels:         email.labels,
    importance:     email.importance,
    source:         email.source,
  };
}

// ---------------------------------------------------------------------------
// Main sync entry point
// ---------------------------------------------------------------------------

export async function syncGmail(
  tenantId: string,
  accountId: string,
  limit = 100,
): Promise<{ written: number; embedded: number }> {
  // Fetch message IDs (token is fetched + refreshed transparently inside gmailGet)
  const listRes = await gmailGet(tenantId, accountId, `/messages?maxResults=${limit}&labelIds=INBOX`);
  const ids: string[] = (listRes.messages ?? []).map((m: any) => m.id);
  if (ids.length === 0) return { written: 0, embedded: 0 };

  // Fetch full messages in parallel batches of 10
  const FETCH_CONCURRENCY = 10;
  const rawMessages: any[] = [];
  for (let i = 0; i < ids.length; i += FETCH_CONCURRENCY) {
    const batch = ids.slice(i, i + FETCH_CONCURRENCY);
    const fetched = await Promise.all(
      batch.map(id => gmailGet(tenantId, accountId, `/messages/${id}?format=full`)),
    );
    rawMessages.push(...fetched);
  }

  // Transform
  const emails = rawMessages.map(raw => transformMessage(raw, accountId));

  // Ensure EmailAccount node exists in FalkorDB
  await graphWrite(
    tenantId,
    `MERGE (a:EmailAccount {accountId: $accountId}) SET a.source = 'gmail'`,
    { accountId },
  );

  // Write
  const col = await emailsCol(tenantId);
  return ingestBatch(col, {
    tenantId,
    collection: 'emails',
    records: emails,
    toMongoDoc:       r => ({ ...r, receivedAt: r.receivedAt, sentAt: r.sentAt }),
    toGraphNode:      emailGraphNode,
    toEmbeddingText:  emailEmbeddingText,
    buildCypher:      emailRelationships,
  });
}

// ---------------------------------------------------------------------------
// Send reply
// ---------------------------------------------------------------------------

function base64UrlEncode(input: string): string {
  return Buffer.from(input, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export async function sendGmailReply(
  tenantId: string,
  accountId: string,
  messageId: string,
  replyText: string,
): Promise<{ sentMessageId: string; threadId: string | null }> {
  // Pull the headers we need to thread the reply correctly
  const original = await gmailGet(
    tenantId,
    accountId,
    `/messages/${messageId}?format=metadata` +
      `&metadataHeaders=Message-ID` +
      `&metadataHeaders=Subject` +
      `&metadataHeaders=From` +
      `&metadataHeaders=References`,
  );
  const origHeaders: Array<{ name: string; value: string }> = original.payload?.headers ?? [];
  const origMessageIdHeader = parseHeader(origHeaders, 'Message-ID');
  const origSubject         = parseHeader(origHeaders, 'Subject') || '';
  const origFrom            = parseHeader(origHeaders, 'From');
  const origReferences      = parseHeader(origHeaders, 'References');
  const threadId: string | null = original.threadId ?? null;

  const { address: toAddress } = parseNameAndAddress(origFrom);
  if (!toAddress) throw new Error('Cannot determine recipient from original message');

  const replySubject = /^re:/i.test(origSubject) ? origSubject : `Re: ${origSubject}`;
  const references   = [origReferences, origMessageIdHeader].filter(Boolean).join(' ');

  const headerLines: string[] = [
    `To: ${toAddress}`,
    `Subject: ${replySubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  if (origMessageIdHeader) headerLines.push(`In-Reply-To: ${origMessageIdHeader}`);
  if (references)          headerLines.push(`References: ${references}`);

  const mime = headerLines.join('\r\n') + '\r\n\r\n' + replyText;
  const raw  = base64UrlEncode(mime);

  const result = await gmailPost(tenantId, accountId, '/messages/send', {
    raw,
    ...(threadId ? { threadId } : {}),
  });

  return {
    sentMessageId: result.id,
    threadId:      result.threadId ?? threadId,
  };
}
