/**
 * Compose the canonical text we embed per email and call voyage-3-lite.
 *
 * Travis 2026-05-15 — emails now carry full bodies + extracted
 * attachment text. The embedding fed to voyage represents the FULL
 * semantic content of the email so:
 *
 *   • Phase β cluster matching can group by real subject matter,
 *     not just headers.
 *   • Phase γ cross-link can semantically match an email's content
 *     against a calendar event's description even when the title
 *     differs (e.g. invite says "Q4 sync", email says "BAYER review
 *     prep").
 *   • Future RAG retrieval over emails (cited Q&A surfaces) returns
 *     hits based on what the email actually says.
 *
 * Embedding text shape:
 *
 *     Subject: <subject>
 *     From: <fromName / fromAddress>
 *     <bodyText>
 *
 *     <attachmentsText if any>
 *
 * Hard cap at ~8000 chars (≈ 2000 tokens). voyage-3-lite accepts up
 * to 32k tokens but quality flattens past ~3-4k for retrieval. The
 * cap lands well inside that and keeps batch throughput high.
 */

import type { CanonicalEmail } from '../canonical/email.js';
import { generateEmbedding, generateEmbeddingsBatch } from '../embeddings.js';
import { EMBEDDING_MODEL_DEFAULT } from '../embeddings/policy.js';

/** Maximum characters we feed to the embedder per email. */
export const EMBED_TEXT_MAX_CHARS = 8000;

export function composeEmailEmbeddingText(email: Pick<
  CanonicalEmail,
  'subject' | 'fromAddress' | 'fromName' | 'bodyText' | 'attachmentsText'
>): string {
  const parts: string[] = [];
  parts.push(`Subject: ${(email.subject ?? '').trim()}`);
  const from = email.fromName ? `${email.fromName} <${email.fromAddress}>` : (email.fromAddress ?? '');
  parts.push(`From: ${from}`);
  parts.push('');
  parts.push((email.bodyText ?? '').trim());
  const attText = (email.attachmentsText ?? '').trim();
  if (attText) {
    parts.push('');
    parts.push(attText);
  }
  const composed = parts.join('\n');
  return composed.length <= EMBED_TEXT_MAX_CHARS
    ? composed
    : composed.slice(0, EMBED_TEXT_MAX_CHARS);
}

/**
 * Embed one email. Returns null on transient failure (network /
 * voyage 5xx) so the caller can persist the email without an
 * embedding rather than failing the whole refresh.
 */
export async function embedEmail(email: Pick<
  CanonicalEmail,
  'subject' | 'fromAddress' | 'fromName' | 'bodyText' | 'attachmentsText'
>): Promise<number[] | null> {
  const text = composeEmailEmbeddingText(email);
  if (!text.trim()) return null;
  try {
    return await generateEmbedding(text, { model: EMBEDDING_MODEL_DEFAULT });
  } catch (err: any) {
    console.warn(`[embed-email] failed: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Embed a batch of emails in a single Voyage call. Preferred over
 * embedEmail-in-loop — voyage accepts up to 128 texts per request and
 * a batch is far cheaper than 128 single calls. Returns one entry per
 * input email (null on per-call failure to map back exactly).
 */
export async function embedEmailsBatch(emails: Array<Pick<
  CanonicalEmail,
  'subject' | 'fromAddress' | 'fromName' | 'bodyText' | 'attachmentsText'
>>): Promise<Array<number[] | null>> {
  if (emails.length === 0) return [];
  const texts = emails.map(composeEmailEmbeddingText);
  // Filter out empty texts but keep indices aligned — voyage rejects
  // empty strings, so we send only non-empty and stitch nulls back in.
  const indexedNonEmpty: Array<{ originalIdx: number; text: string }> = [];
  for (let i = 0; i < texts.length; i++) {
    if (texts[i].trim()) indexedNonEmpty.push({ originalIdx: i, text: texts[i] });
  }
  if (indexedNonEmpty.length === 0) return emails.map(() => null);

  try {
    const vectors = await generateEmbeddingsBatch(
      indexedNonEmpty.map(x => x.text),
      { model: EMBEDDING_MODEL_DEFAULT },
    );
    const out: Array<number[] | null> = new Array(emails.length).fill(null);
    for (let i = 0; i < indexedNonEmpty.length; i++) {
      out[indexedNonEmpty[i].originalIdx] = vectors[i] ?? null;
    }
    return out;
  } catch (err: any) {
    console.warn(`[embed-email] batch failed: ${err?.message ?? err}`);
    return emails.map(() => null);
  }
}
