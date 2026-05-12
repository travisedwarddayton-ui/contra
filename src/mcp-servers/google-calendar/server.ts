/**
 * mcp-google-calendar — self-hosted MCP server for Google Calendar.
 *
 * Wraps Google Calendar API v3 behind MCP. Stdio transport, spawned per-call
 * by mcporter; receives a fresh access_token via env (`GCAL_ACCESS_TOKEN`).
 * Per-tenant isolation enforced by Contra before spawn — this server has no
 * tenant concept and does no token refresh of its own.
 *
 * Required scope on the token: `https://www.googleapis.com/auth/calendar.readonly`
 * (read paths) or `https://www.googleapis.com/auth/calendar.events` (create/update).
 *
 * Tools:
 *   list_calendars  — list calendars on the user's calendarList
 *   list_events     — events for a calendar within a time range
 *   get_event       — single event by id
 *   create_event    — create a new event on a calendar
 *
 * Run:
 *   GCAL_ACCESS_TOKEN=<oauth-access-token> node dist/mcp-servers/google-calendar/server.js
 *
 * mcporter config (per-tenant, written by gcal-agent):
 *   {
 *     "mcpServers": {
 *       "google_calendar": {
 *         "command": "node",
 *         "args":    ["dist/mcp-servers/google-calendar/server.js"],
 *         "env":     { "GCAL_ACCESS_TOKEN": "ya29...." }
 *       }
 *     }
 *   }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { google } from 'googleapis';
import { z } from 'zod';

function accessToken(): string {
  const t = process.env.GCAL_ACCESS_TOKEN;
  if (!t) throw new Error('GCAL_ACCESS_TOKEN environment variable is required');
  return t;
}

function calClient() {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken() });
  return google.calendar({ version: 'v3', auth });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-google-calendar',
  version: '0.1.0',
});

// ---- list_calendars -------------------------------------------------------

server.registerTool(
  'list_calendars',
  {
    title: 'List Google calendars',
    description:
      'List the user\'s calendars (primary + shared). Returns id, summary, ' +
      'timeZone, accessRole, primary flag.',
    inputSchema: {},
  },
  async () => {
    const cal = calClient();
    const r = await cal.calendarList.list({ maxResults: 100 });
    const calendars = (r.data.items ?? []).map(c => ({
      id:         c.id,
      summary:    c.summary,
      timeZone:   c.timeZone,
      accessRole: c.accessRole,
      primary:    c.primary === true,
      selected:   c.selected === true,
      colorId:    c.colorId ?? null,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(calendars) }] };
  },
);

// ---- list_events ----------------------------------------------------------

server.registerTool(
  'list_events',
  {
    title: 'List events from a Google Calendar',
    description:
      'List events within a time range. Defaults to "primary" calendar and ' +
      'a 7-day window starting now. Always expands recurring events into ' +
      'instances (singleEvents=true) and orders by start time.',
    inputSchema: {
      calendarId: z.string().optional().describe('Calendar id. Default: "primary".'),
      timeMin:    z.string().optional().describe('ISO 8601 lower bound. Default: now.'),
      timeMax:    z.string().optional().describe('ISO 8601 upper bound. Default: now + 7 days.'),
      query:      z.string().optional().describe('Free-text search across title / description / location.'),
      limit:      z.number().int().min(1).max(250).optional().describe('Max events (default 50).'),
    },
  },
  async ({ calendarId, timeMin, timeMax, query, limit }) => {
    const cal = calClient();
    const now = new Date();
    const max = new Date(now.getTime() + 7 * 24 * 60 * 60_000);
    const r = await cal.events.list({
      calendarId:    calendarId ?? 'primary',
      timeMin:       timeMin ?? now.toISOString(),
      timeMax:       timeMax ?? max.toISOString(),
      q:             query,
      singleEvents:  true,
      orderBy:       'startTime',
      maxResults:    limit ?? 50,
    });
    const events = (r.data.items ?? []).map((e) => ({
      id:                 e.id,
      iCalUID:            e.iCalUID ?? null,
      calendarId:         calendarId ?? 'primary',
      status:             e.status ?? 'confirmed',
      visibility:         e.visibility ?? 'default',
      summary:            e.summary ?? '',
      description:        e.description ?? null,
      location:           e.location ?? null,
      start:              e.start ?? null,           // { dateTime, timeZone } or { date }
      end:                e.end ?? null,
      timeZone:           e.start?.timeZone ?? e.end?.timeZone ?? null,
      organizer:          e.organizer ?? null,       // { email, displayName, self }
      attendees:          e.attendees ?? [],
      hangoutLink:        e.hangoutLink ?? null,
      conferenceData:     e.conferenceData ?? null,
      htmlLink:           e.htmlLink ?? null,
      recurrence:         e.recurrence ?? null,      // ["RRULE:..."] when present on a master
      recurringEventId:   e.recurringEventId ?? null,
      created:            e.created ?? null,
      updated:            e.updated ?? null,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(events) }] };
  },
);

// ---- get_event ------------------------------------------------------------

server.registerTool(
  'get_event',
  {
    title: 'Get a single Google Calendar event',
    description: 'Fetch a single event by id from a specific calendar.',
    inputSchema: {
      calendarId: z.string().optional().describe('Calendar id. Default: "primary".'),
      eventId:    z.string().describe('Event id (the same id as returned by list_events).'),
    },
  },
  async ({ calendarId, eventId }) => {
    const cal = calClient();
    const r = await cal.events.get({
      calendarId: calendarId ?? 'primary',
      eventId,
    });
    return { content: [{ type: 'text', text: JSON.stringify(r.data) }] };
  },
);

// ---- create_event ---------------------------------------------------------
//
// HARD CONFLICT-CHECK GATE (Travis 2026-05-12).
//
// Earlier versions of this tool called events.insert directly. The agent
// could (and did) place "Deep work 9:00-11:00" on top of an existing 9:30
// meeting because nothing on the server side stopped it. Travis caught
// the regression with a screenshot showing overlapping 9am slots across
// Wed/Thu/Fri.
//
// New contract: every create_event call first lists existing events in
// the [start, end] window. If ANY event overlaps (existing.start < new.end
// AND existing.end > new.start), the insert is REFUSED with isError:true
// and a structured payload listing the conflicting events. The agent must
// then either pick a different slot or skip the action — it cannot
// stomp on an existing booking.
//
// `allow_conflict: true` is the explicit escape hatch when the agent
// legitimately needs to double-book (multi-track day, optional attendee,
// etc). Default is false. The flag is logged so we can audit forced
// overlaps later.

server.registerTool(
  'create_event',
  {
    title: 'Create a Google Calendar event (conflict-checked)',
    description:
      'Create a new event on a calendar. Requires the calendar.events scope ' +
      '(read-only tokens will get a 403). Pass start/end as ISO 8601 with ' +
      'timezone offset, or date-only for all-day events. ' +
      'IMPORTANT: by default this tool REFUSES to create an event that ' +
      'overlaps any existing event in the window. If the response is ' +
      'isError with reason="conflict", pick a different time slot (the ' +
      'response includes the conflicting events). Pass allow_conflict=true ' +
      'ONLY when the user explicitly wants a double-booking.',
    inputSchema: {
      calendarId:     z.string().optional().describe('Calendar id. Default: "primary".'),
      summary:        z.string().min(1).describe('Event title.'),
      description:    z.string().optional(),
      location:       z.string().optional(),
      start:          z.string().describe('ISO 8601 start. e.g. "2026-05-08T10:00:00+02:00".'),
      end:            z.string().describe('ISO 8601 end. e.g. "2026-05-08T11:00:00+02:00".'),
      timeZone:       z.string().optional().describe('IANA tz; default: account default.'),
      attendees:      z.array(z.string().email()).optional().describe('Invitee emails.'),
      allow_conflict: z.boolean().optional().describe('Force-allow overlap with existing events. Default false — overlap is refused.'),
    },
  },
  async ({ calendarId, summary, description, location, start, end, timeZone, attendees, allow_conflict }) => {
    const cal     = calClient();
    const calId   = calendarId ?? 'primary';
    const newStart = new Date(start);
    const newEnd   = new Date(end);
    if (!Number.isFinite(newStart.getTime()) || !Number.isFinite(newEnd.getTime())) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ reason: 'invalid_range', message: `bad start/end ISO: start=${start} end=${end}` }) }],
      };
    }
    if (newEnd.getTime() <= newStart.getTime()) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ reason: 'invalid_range', message: 'end must be after start' }) }],
      };
    }

    // ── Conflict-check gate ───────────────────────────────────────────────
    if (!allow_conflict) {
      // Pad the lookup window by 1ms on each side; Google's timeMin/Max
      // are inclusive but we want strictly overlapping events. We do the
      // strict overlap check ourselves on the response.
      const probe = await cal.events.list({
        calendarId:   calId,
        timeMin:      newStart.toISOString(),
        timeMax:      newEnd.toISOString(),
        singleEvents: true,
        orderBy:      'startTime',
        maxResults:   50,
      });
      const conflicts = (probe.data.items ?? []).filter((e) => {
        if (e.status === 'cancelled') return false;          // dismissed events don't count
        const exStartIso = e.start?.dateTime ?? e.start?.date;
        const exEndIso   = e.end?.dateTime   ?? e.end?.date;
        if (!exStartIso || !exEndIso) return false;
        const exStart = new Date(exStartIso).getTime();
        const exEnd   = new Date(exEndIso).getTime();
        // Strict overlap: shared(start, end) length > 0.
        return exStart < newEnd.getTime() && exEnd > newStart.getTime();
      });
      if (conflicts.length > 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              reason:   'conflict',
              message:  `Refusing to create "${summary}" — ${conflicts.length} existing event(s) overlap [${start} → ${end}]. Pick a different slot or pass allow_conflict=true.`,
              requested: { summary, start, end },
              conflicts: conflicts.map((c) => ({
                id:      c.id,
                summary: c.summary ?? '',
                start:   c.start?.dateTime ?? c.start?.date ?? null,
                end:     c.end?.dateTime   ?? c.end?.date   ?? null,
              })),
            }),
          }],
        };
      }
    } else {
      process.stderr.write(`[mcp-google-calendar] allow_conflict=true accepted for "${summary}" ${start} → ${end}\n`);
    }

    const r = await cal.events.insert({
      calendarId: calId,
      requestBody: {
        summary,
        description,
        location,
        start: { dateTime: start, timeZone },
        end:   { dateTime: end,   timeZone },
        attendees: (attendees ?? []).map(email => ({ email })),
      },
    });
    return { content: [{ type: 'text', text: JSON.stringify({
      id:        r.data.id,
      htmlLink:  r.data.htmlLink,
      status:    r.data.status,
    }) }] };
  },
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[mcp-google-calendar] ready\n');
}

main().catch((err) => {
  process.stderr.write(`[mcp-google-calendar] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
