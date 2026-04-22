/**
 * Outlook connector — initial sync
 * Microsoft Graph API → CanonicalEmail → MongoDB + FalkorDB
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

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me';

// ---------------------------------------------------------------------------
// API helpers — auto-refresh on expiry, one-shot retry on unexpected 401
// ---------------------------------------------------------------------------

async function graphGet(tenantId: string, accountId: string, path: string): Promise<any> {
  return graphCall(tenantId, accountId, path, { method: 'GET' });
}

async function graphCall(
  tenantId: string,
  accountId: string,
  path: string,
  init: RequestInit,
  _retried = false,
): Promise<any> {
  const accessToken = await getValidAccessToken(tenantId, accountId);
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (res.status === 401 && !_retried) {
    await getValidAccessToken(tenantId, accountId, true);
    return graphCall(tenantId, accountId, path, init, true);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Microsoft Graph ${res.status} on ${path}: ${txt.slice(0, 300)}`);
  }
  return res.json();
}

function extractAddress(emailAddress: { name?: string; address: string } | undefined): string {
  return (emailAddress?.address ?? '').toLowerCase();
}

function extractName(emailAddress: { name?: string; address: string } | undefined): string | null {
  return emailAddress?.name?.trim() || null;
}

function importanceMap(raw: string): 'low' | 'normal' | 'high' {
  if (raw === 'high') return 'high';
  if (raw === 'low')  return 'low';
  return 'normal';
}

// ---------------------------------------------------------------------------
// Transform raw Graph message → CanonicalEmail
// ---------------------------------------------------------------------------

function transformMessage(raw: any, accountId: string): CanonicalEmail {
  const from    = raw.from?.emailAddress;
  const toList  = (raw.toRecipients ?? []).map((r: any) => extractAddress(r.emailAddress));
  const ccList  = (raw.ccRecipients ?? []).map((r: any) => extractAddress(r.emailAddress));
  const bccList = (raw.bccRecipients ?? []).map((r: any) => extractAddress(r.emailAddress));

  const bodyHtml = raw.body?.contentType === 'html' ? raw.body.content : null;
  const bodyText = raw.body?.contentType === 'text'
    ? raw.body.content
    : (bodyHtml
        ? bodyHtml
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/p>/gi, '\n')
            .replace(/<\/div>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim()
        : '');

  return {
    messageId:       raw.id,
    accountId,
    threadId:        raw.conversationId ?? null,
    source:          'outlook',
    subject:         raw.subject || '(no subject)',
    fromAddress:     extractAddress(from),
    fromName:        extractName(from),
    toAddresses:     toList,
    ccAddresses:     ccList,
    bccAddresses:    bccList,
    replyToAddress:  null,
    bodyText,
    bodyHtml,
    snippet:         (raw.bodyPreview ?? '').slice(0, 200),
    receivedAt:      new Date(raw.receivedDateTime),
    sentAt:          raw.sentDateTime ? new Date(raw.sentDateTime) : null,
    isRead:          raw.isRead ?? false,
    isStarred:       raw.flag?.flagStatus === 'flagged',
    isDraft:         raw.isDraft ?? false,
    hasAttachments:  raw.hasAttachments ?? false,
    attachmentCount: raw.hasAttachments ? 1 : 0, // count not in list endpoint
    labels:          raw.categories ?? [],
    importance:      importanceMap(raw.importance ?? 'normal'),
    sizeBytes:       null,
  };
}

// ---------------------------------------------------------------------------
// FalkorDB relationships (same pattern as Gmail)
// ---------------------------------------------------------------------------

function emailRelationships(email: CanonicalEmail): CypherOp[] {
  const ops: CypherOp[] = [];

  ops.push({
    cypher: `MATCH (a:EmailAccount {accountId: $accountId}), (e:Email {messageId: $messageId})
             MERGE (a)-[:RECEIVED]->(e)`,
    params: { accountId: email.accountId, messageId: email.messageId },
  });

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

function emailEmbeddingText(email: CanonicalEmail): string {
  return [
    `Subject: ${email.subject}`,
    `From: ${email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress}`,
    `Date: ${email.receivedAt.toISOString().slice(0, 10)}`,
    email.labels.length ? `Categories: ${email.labels.join(', ')}` : null,
    `Preview: ${email.snippet}`,
  ].filter(Boolean).join(' | ');
}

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

export async function syncOutlook(
  tenantId: string,
  accountId: string,
  limit = 100,
): Promise<{ written: number; embedded: number }> {
  // Fetch messages from inbox, sorted newest first (token handled inside graphGet)
  const res = await graphGet(
    tenantId,
    accountId,
    `/mailFolders/inbox/messages?$top=${limit}&$orderby=receivedDateTime+desc&$select=id,conversationId,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,isRead,isDraft,hasAttachments,bodyPreview,body,categories,importance,flag`,
  );

  const rawMessages: any[] = res.value ?? [];
  if (rawMessages.length === 0) return { written: 0, embedded: 0 };

  const emails = rawMessages.map(raw => transformMessage(raw, accountId));

  await graphWrite(
    tenantId,
    `MERGE (a:EmailAccount {accountId: $accountId}) SET a.source = 'outlook'`,
    { accountId },
  );

  const col = await emailsCol(tenantId);
  return ingestBatch(col, {
    tenantId,
    collection:      'emails',
    records:         emails,
    toMongoDoc:      r => ({ ...r }),
    toGraphNode:     emailGraphNode,
    toEmbeddingText: emailEmbeddingText,
    buildCypher:     emailRelationships,
  });
}
