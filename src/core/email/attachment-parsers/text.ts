/**
 * Plain-text and HTML attachment parsers.
 *
 * text/*       → decode as UTF-8 (or US-ASCII / Latin-1 fallback)
 * text/html    → decode then strip via htmlToText
 *
 * Anything that's not text/* / application/pdf / text/calendar is
 * marked `unsupported` by the dispatcher and not routed here.
 */

import type { CanonicalAttachment } from '../../canonical/email.js';
import { MAX_ATTACHMENT_BYTES } from '../../canonical/email.js';
import { htmlToText } from '../html-to-text.js';

export function parseTextAttachment(args: {
  attachmentId: string;
  filename:     string;
  mimeType:     string;
  bytes:        Buffer;
}): CanonicalAttachment {
  const { attachmentId, filename, mimeType, bytes } = args;

  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    return {
      attachmentId, filename, mimeType,
      sizeBytes:     bytes.length,
      extractedText: '',
      parseStatus:   'too_large',
      parseError:    `attachment ${bytes.length} bytes exceeds MAX_ATTACHMENT_BYTES=${MAX_ATTACHMENT_BYTES}`,
    };
  }

  try {
    let text = bytes.toString('utf-8');
    if (mimeType.toLowerCase() === 'text/html') {
      text = htmlToText(text);
    }
    return {
      attachmentId, filename, mimeType,
      sizeBytes:     bytes.length,
      extractedText: text.trim(),
      parseStatus:   'extracted',
      parseError:    null,
    };
  } catch (err: any) {
    return {
      attachmentId, filename, mimeType,
      sizeBytes:     bytes.length,
      extractedText: '',
      parseStatus:   'parse_error',
      parseError:    String(err?.message ?? err).slice(0, 500),
    };
  }
}
