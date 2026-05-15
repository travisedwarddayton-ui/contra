/**
 * Attachment parser dispatcher.
 *
 * Routes per MIME type to the right parser. Anything unrouted lands
 * as `unsupported` with empty extracted text — by design, so the
 * intent extractor isn't given garbage.
 *
 * Supported today:
 *   text/plain, text/csv, text/*    → text passthrough
 *   text/html                       → HTML strip
 *   application/pdf                 → pdf-parse
 *   text/calendar (or .ics)         → ICS event extractor
 *
 * Explicitly unsupported (skipped, not "tried and failed"):
 *   image/*, video/*, audio/*       — vision/transcription out of scope
 *   application/zip                 — would need recursive extraction
 *   docx/xlsx                       — need office-doc parsers, deferred
 *
 * Adding a new format: implement a parser that returns CanonicalAttachment
 * and register the MIME predicate in the dispatcher below. Keep the
 * extractedText as plain text — the embedding + LLM both work on it.
 */

import type { CanonicalAttachment } from '../../canonical/email.js';
import { parsePdfAttachment } from './pdf.js';
import { parseIcsAttachment } from './ics.js';
import { parseTextAttachment } from './text.js';

export interface AttachmentInput {
  attachmentId: string;
  filename:     string;
  mimeType:     string;
  bytes:        Buffer;
}

export async function parseAttachment(input: AttachmentInput): Promise<CanonicalAttachment> {
  const mt = input.mimeType.toLowerCase();
  const fnLower = input.filename.toLowerCase();

  // PDF.
  if (mt === 'application/pdf' || fnLower.endsWith('.pdf')) {
    return parsePdfAttachment(input);
  }

  // ICS (calendar invite).
  if (mt === 'text/calendar' || mt === 'application/ics' || fnLower.endsWith('.ics')) {
    return parseIcsAttachment(input);
  }

  // Any text/* — html, plain, csv, markdown, etc.
  if (mt.startsWith('text/')) {
    return parseTextAttachment(input);
  }

  // Unsupported. Don't try, don't fail noisily — just record the
  // fact so the audit chain explains why a date inside (e.g.) a
  // .docx attachment didn't reach the planner.
  return {
    attachmentId: input.attachmentId,
    filename:     input.filename,
    mimeType:     input.mimeType,
    sizeBytes:    input.bytes.length,
    extractedText: '',
    parseStatus:   'unsupported',
    parseError:    null,
  };
}

/**
 * Compose the per-email concatenated attachment text. Pre-built at
 * canonicalisation time so the intent extractor + embedder don't
 * each walk the array.
 *
 * Each attachment is prefixed with a header line so the LLM can tell
 * one apart from the next. Unsupported attachments still get a
 * header (so the LLM sees that an attachment exists) but no text.
 */
export function composeAttachmentsText(attachments: CanonicalAttachment[]): string {
  if (attachments.length === 0) return '';
  const parts: string[] = [];
  for (const a of attachments) {
    parts.push(`--- Attachment: ${a.filename} (${a.mimeType}, ${a.sizeBytes} bytes, status=${a.parseStatus}) ---`);
    if (a.extractedText) parts.push(a.extractedText);
  }
  return parts.join('\n');
}
