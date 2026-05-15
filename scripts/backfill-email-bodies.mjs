#!/usr/bin/env node
/**
 * Backfill: re-fetch full bodies + attachments for emails that came in
 * under the snippet-only ingest path (pre-2026-05-15).
 *
 * Scope: any `emails` row in the tenant's Mongo where bodyText.length
 * is suspiciously small (≤ 200 chars, the Gmail snippet ceiling) AND
 * the source is 'gmail'. Outlook rows already have HTML-stripped
 * bodies under the older path; we leave them alone unless explicitly
 * told to also backfill those.
 *
 * For each match:
 *   1. Call gmail.get_message to fetch full payload + attachment meta.
 *   2. For each attachment, call gmail.get_attachment + parse.
 *   3. Re-embed via voyage-3-lite over subject + body + attachments.
 *   4. Re-persist via persistCanonicalEmails (idempotent upsert).
 *   5. Re-run intent extraction for the affected threads so dueAt
 *      fields land in action_items / commitments.
 *
 * Usage (inside the container):
 *   node scripts/backfill-email-bodies.mjs <tenantId> [--dry-run] [--limit=N]
 *
 * Idempotent: re-running on the same row is harmless (same MERGE keys,
 * same embedding, same intent extraction with deterministic IDs).
 */

import { getTenantDb } from '../dist/core/db/mongo.js';
import { callToolForTenant } from '../dist/core/agents/mcp.js';
import { persistCanonicalEmails } from '../dist/core/canonical/persist-emails.js';
import { parseAttachment, composeAttachmentsText } from '../dist/core/email/attachment-parsers/dispatch.js';
import { htmlToText } from '../dist/core/email/html-to-text.js';
import { embedEmailsBatch } from '../dist/core/email/embed-email.js';
import { runEmailDAGForThread } from '../dist/agents/email/dag-graph.js';

const GMAIL_MCP_SERVER_NAME = 'gmail';
const SNIPPET_THRESHOLD = 200;
const CONCURRENCY = 4;          // conservative for backfill — not blocking refresh

async function main() {
  const args = process.argv.slice(2);
  const tenantId = args[0];
  if (!tenantId) {
    console.error('usage: node scripts/backfill-email-bodies.mjs <tenantId> [--dry-run] [--limit=N]');
    process.exit(1);
  }
  const dryRun = args.includes('--dry-run');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 0;

  const db = await getTenantDb(tenantId);

  // Find candidates: gmail emails with body ≤ snippet threshold OR
  // missing the new fields we expect under the engineered pipeline.
  const filter = {
    source: 'gmail',
    $or: [
      { 'bodyText.200': { $exists: false } },   // bodyText length < 200 (Mongo trick: array-index syntax over string is undefined)
      { attachments: { $exists: false } },
      { attachmentsText: { $exists: false } },
      { embedding: { $exists: false } },
      { embedding: null },
    ],
  };
  // The bodyText.200 trick doesn't quite work — fall back to JS-side filter.
  const cursor = db.collection('emails').find({ source: 'gmail' });
  let candidates = [];
  while (await cursor.hasNext()) {
    const e = await cursor.next();
    if (!e) break;
    const tooShort = (e.bodyText ?? '').length <= SNIPPET_THRESHOLD;
    const missingAtt = !Array.isArray(e.attachments);
    const missingEmbed = !Array.isArray(e.embedding) || e.embedding.length === 0;
    if (tooShort || missingAtt || missingEmbed) candidates.push(e);
    if (limit > 0 && candidates.length >= limit) break;
  }
  console.log(`[backfill] found ${candidates.length} candidates (snippet-only or missing attachments/embedding)`);
  if (dryRun) {
    for (const c of candidates.slice(0, 10)) {
      console.log(`  • ${c.messageId} bodyLen=${(c.bodyText ?? '').length} hasAttachments=${c.hasAttachments} hasEmbedding=${Array.isArray(c.embedding)}`);
    }
    if (candidates.length > 10) console.log(`  …and ${candidates.length - 10} more`);
    process.exit(0);
  }
  if (candidates.length === 0) {
    console.log('[backfill] nothing to do');
    process.exit(0);
  }

  // Process in batches of CONCURRENCY messages at a time. For each,
  // call get_message, then fan-out get_attachment, then build
  // CanonicalEmail. Embed in one batch at the end. Persist in one
  // bulk write. Re-run intent extraction for affected threads.
  const affectedThreads = new Set();
  let processed = 0;
  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    const slice = candidates.slice(i, i + CONCURRENCY);
    const refreshed = await Promise.all(slice.map(async (e) => {
      const gmailId = String(e.messageId ?? '').replace(/^gmail:/, '');
      try {
        const r = await callToolForTenant(tenantId, GMAIL_MCP_SERVER_NAME, 'get_message', { messageId: gmailId });
        const m = extractJson(r);
        if (!m || !m.id) return null;
        // Fetch attachments.
        const atts = [];
        for (const a of (m.attachments ?? [])) {
          try {
            const ar = await callToolForTenant(tenantId, GMAIL_MCP_SERVER_NAME, 'get_attachment', {
              messageId: gmailId, attachmentId: a.attachmentId,
            });
            const payload = extractJson(ar);
            const bytes = payload?.base64 ? Buffer.from(payload.base64, 'base64') : Buffer.alloc(0);
            const parsed = await parseAttachment({
              attachmentId: a.attachmentId,
              filename:     a.filename,
              mimeType:     a.mimeType,
              bytes,
            });
            atts.push(parsed);
          } catch (err) {
            console.warn(`[backfill] attachment failed (msg=${gmailId}, att=${a.attachmentId}): ${err?.message ?? err}`);
          }
        }
        const bodyText = String(m.bodyText ?? '');
        const bodyHtml = m.bodyHtml ? String(m.bodyHtml) : null;
        const finalBody = bodyText.trim() ? bodyText : (bodyHtml ? htmlToText(bodyHtml) : '');
        const attachmentsText = composeAttachmentsText(atts);
        return {
          messageId:       `gmail:${m.id}`,
          accountId:       e.accountId,
          threadId:        e.threadId,
          source:          'gmail',
          subject:         e.subject,
          fromAddress:     e.fromAddress,
          fromName:        e.fromName ?? null,
          toAddresses:     parseAddressList(String(m.to ?? '')),
          ccAddresses:     parseAddressList(String(m.cc ?? '')),
          bccAddresses:    parseAddressList(String(m.bcc ?? '')),
          replyToAddress:  parseAddressList(String(m.replyTo ?? ''))[0] ?? null,
          bodyText:        finalBody,
          bodyHtml,
          snippet:         e.snippet ?? '',
          attachments:     atts,
          attachmentsText,
          embedding:       null,
          receivedAt:      e.receivedAt instanceof Date ? e.receivedAt : new Date(e.receivedAt),
          sentAt:          null,
          isRead:          Boolean(e.isRead),
          isStarred:       Boolean(e.isStarred),
          isDraft:         Boolean(e.isDraft),
          hasAttachments:  atts.length > 0,
          attachmentCount: atts.length,
          labels:          Array.isArray(e.labels) ? e.labels : [],
          importance:      e.importance ?? 'normal',
          sizeBytes:       Number(m.sizeEstimate ?? 0) || null,
        };
      } catch (err) {
        console.warn(`[backfill] get_message failed for ${gmailId}: ${err?.message ?? err}`);
        return null;
      }
    }));

    const ok = refreshed.filter(Boolean);
    if (ok.length === 0) continue;

    // Embed batch.
    const vectors = await embedEmailsBatch(ok);
    const withEmbed = ok.map((e, idx) => ({ ...e, embedding: vectors[idx] ?? null }));

    // Persist.
    await persistCanonicalEmails({ tenantId, emails: withEmbed });
    processed += withEmbed.length;
    for (const e of withEmbed) {
      if (e.threadId) affectedThreads.add(e.threadId);
    }
    console.log(`[backfill] processed batch ${i / CONCURRENCY + 1}: ${withEmbed.length} emails`);
  }

  // Re-run intent extraction for affected threads. We don't know the
  // user's mail addresses from the rows alone — re-derive from the
  // emails we just refreshed (every fromAddress that was outbound on
  // any of those rows is a candidate). Simpler: just pass all
  // canonical fromAddresses we saw — the extractor uses the list for
  // direction inference, not auth.
  if (affectedThreads.size > 0) {
    const fromAddresses = await db.collection('emails').distinct('fromAddress');
    console.log(`[backfill] re-running intent extraction for ${affectedThreads.size} threads`);
    for (const tid of affectedThreads) {
      try {
        await runEmailDAGForThread({ tenantId, threadId: tid, myAddresses: fromAddresses });
      } catch (err) {
        console.warn(`[backfill] re-extract failed for thread ${tid}: ${err?.message ?? err}`);
      }
    }
  }

  console.log(`[backfill] done — refreshed ${processed} emails, re-extracted intent for ${affectedThreads.size} threads`);
  process.exit(0);
}

function extractJson(r) {
  if (!r) return null;
  if (Array.isArray(r?.content)) {
    for (const p of r.content) {
      if (p?.type === 'text' && typeof p.text === 'string') {
        try { return JSON.parse(p.text); } catch {}
      }
    }
  }
  return null;
}

function parseAddressList(raw) {
  if (!raw) return [];
  return raw.split(',').map(s => {
    const m = s.match(/<([^>]+)>/);
    return (m ? m[1] : s).trim().toLowerCase();
  }).filter(s => s.includes('@'));
}

main().catch((err) => {
  console.error('[backfill] fatal:', err);
  process.exit(1);
});
