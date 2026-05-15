/**
 * ICS (RFC 5545) calendar invite parser.
 *
 * Calendar invites are the #1 attachment with date content that the
 * v1 snippet-only pipeline was missing. Every Google Calendar /
 * Outlook / iCloud invite arrives as `invite.ics` (mime
 * `text/calendar`) — body contains DTSTART, DTEND, SUMMARY,
 * DESCRIPTION, LOCATION, ORGANIZER.
 *
 * This is a deliberately minimal parser — we only extract the fields
 * the intent extractor and the calendar planner actually consume:
 *
 *   SUMMARY        → event title
 *   DTSTART        → event start (ISO normalised)
 *   DTEND          → event end (ISO normalised)
 *   DESCRIPTION    → free-text description (may itself contain dates)
 *   LOCATION       → physical or virtual location
 *   ORGANIZER      → email of the organiser
 *
 * RRULE / VTIMEZONE / VALARM are NOT parsed — they don't change the
 * primary event we want the LLM to see. If we later need recurring
 * invites we'd swap in `ical.js` (npm) which has full RFC 5545 cover.
 *
 * Output text shape is human-readable so the LLM can pattern-match:
 *
 *     Calendar invite (invite.ics):
 *       Summary: Q4 review with BAYER
 *       Starts:  2026-05-21T15:00:00Z
 *       Ends:    2026-05-21T16:00:00Z
 *       Location: Google Meet — meet.google.com/abc-defg-hij
 *       Description: Quarterly portfolio sync. Agenda attached.
 *       Organizer: legal@bayer.com
 */

import type { CanonicalAttachment } from '../../canonical/email.js';

const KEY_FIELDS = ['SUMMARY', 'DTSTART', 'DTEND', 'DESCRIPTION', 'LOCATION', 'ORGANIZER'] as const;
type KeyField = typeof KEY_FIELDS[number];

export async function parseIcsAttachment(args: {
  attachmentId: string;
  filename:     string;
  mimeType:     string;
  bytes:        Buffer;
}): Promise<CanonicalAttachment> {
  const { attachmentId, filename, mimeType, bytes } = args;

  try {
    const raw = bytes.toString('utf-8');
    // ICS lines are CRLF-separated. Continuation lines start with a
    // space or tab — fold them back into the prior line before parsing.
    const unfolded = raw.replace(/\r?\n[ \t]/g, '');
    const lines = unfolded.split(/\r?\n/);

    // Find every VEVENT block (an invite can technically contain
    // multiple VEVENTs — recurring exceptions, supplementary events).
    const events: Array<Partial<Record<KeyField, string>>> = [];
    let current: Partial<Record<KeyField, string>> | null = null;
    for (const line of lines) {
      if (line === 'BEGIN:VEVENT') {
        current = {};
        continue;
      }
      if (line === 'END:VEVENT') {
        if (current) events.push(current);
        current = null;
        continue;
      }
      if (!current) continue;
      // Property line shape: KEY[;PARAM=VALUE]:VALUE
      // We take the literal value verbatim (no decoding of escaped
      // commas / semicolons — DESCRIPTION uses \n and \, but the LLM
      // copes with both raw and decoded).
      const colonIdx = line.indexOf(':');
      if (colonIdx < 0) continue;
      const head = line.slice(0, colonIdx);
      const value = line.slice(colonIdx + 1);
      const propName = head.split(';')[0].toUpperCase() as KeyField;
      if ((KEY_FIELDS as readonly string[]).includes(propName)) {
        current[propName] = decodeIcsValue(value);
      }
    }

    if (events.length === 0) {
      return {
        attachmentId, filename, mimeType,
        sizeBytes:     bytes.length,
        extractedText: '',
        parseStatus:   'parse_error',
        parseError:    'ICS file contains no VEVENT blocks',
      };
    }

    // Render each event as a human-readable paragraph.
    const parts: string[] = [];
    parts.push(`Calendar invite (${filename}):`);
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (events.length > 1) parts.push(`\n[Event ${i + 1}/${events.length}]`);
      if (ev.SUMMARY)     parts.push(`  Summary: ${ev.SUMMARY}`);
      if (ev.DTSTART)     parts.push(`  Starts:  ${normalizeIcsDateTime(ev.DTSTART)}`);
      if (ev.DTEND)       parts.push(`  Ends:    ${normalizeIcsDateTime(ev.DTEND)}`);
      if (ev.LOCATION)    parts.push(`  Location: ${ev.LOCATION}`);
      if (ev.ORGANIZER)   parts.push(`  Organizer: ${ev.ORGANIZER.replace(/^mailto:/i, '')}`);
      if (ev.DESCRIPTION) parts.push(`  Description: ${ev.DESCRIPTION}`);
    }

    return {
      attachmentId, filename, mimeType,
      sizeBytes:     bytes.length,
      extractedText: parts.join('\n'),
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

/** Decode ICS escape sequences in TEXT values. RFC 5545 §3.3.11. */
function decodeIcsValue(raw: string): string {
  return raw
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g,  ',')
    .replace(/\\;/g,  ';')
    .replace(/\\\\/g, '\\');
}

/**
 * ICS datetimes come in three shapes:
 *   • 20260521T150000Z         UTC
 *   • 20260521T150000          local (no TZ — needs VTIMEZONE for full
 *                              resolution; we surface as ISO without offset)
 *   • 20260521                 date-only (all-day event)
 *
 * We normalise to ISO 8601 so the intent extractor and the planner
 * see the same shape they expect from every other source.
 */
function normalizeIcsDateTime(raw: string): string {
  const v = raw.trim();
  const allDayMatch = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (allDayMatch) {
    return `${allDayMatch[1]}-${allDayMatch[2]}-${allDayMatch[3]}`;
  }
  const dtMatch = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (dtMatch) {
    const [, y, m, d, hh, mm, ss, z] = dtMatch;
    return `${y}-${m}-${d}T${hh}:${mm}:${ss}${z}`;
  }
  return v;  // unknown shape — surface as-is
}
