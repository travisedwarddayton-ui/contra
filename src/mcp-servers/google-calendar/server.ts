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

// ---- delete_event ---------------------------------------------------------
//
// RECONCILER PRIMITIVE (Travis 2026-05-12).
//
// Single-event delete with defense-in-depth: before calling
// events.delete, we re-fetch the event and verify its description
// contains one of the agent-author markers (Source: WeekPlan or
// Source: Calendar agent optimisation). If not, the call returns
// isError + reason="not_agent_authored" and refuses. This is the same
// safety filter the higher-level reconciler enforces — defense in
// depth means it's also enforced at the point of action, so a buggy
// caller can't ever talk us into deleting a user-owned event.
//
// `allow_user_owned: true` is the explicit (logged) escape hatch for
// the rare case the user manually invokes "delete this event for me".

const RECON_MARKERS = ['Source: WeekPlan', 'Source: Calendar agent optimisation'];

server.registerTool(
  'delete_event',
  {
    title: 'Delete a calendar event (agent-authored guard)',
    description:
      'Delete a single Google Calendar event by id. SAFETY: by default, refuses to delete an event ' +
      'whose description does not contain "Source: WeekPlan" or "Source: Calendar agent optimisation" ' +
      '(returns isError, reason="not_agent_authored"). This makes it safe for the reconciler to drive ' +
      'bulk deletes without risk of touching user-owned events. Pass allow_user_owned=true ONLY when ' +
      'the user explicitly asked to delete a specific event.',
    inputSchema: {
      calendarId:       z.string().optional().describe('Calendar id. Default: "primary".'),
      eventId:          z.string().describe('Google Calendar event id.'),
      allow_user_owned: z.boolean().optional().describe('Skip the agent-author guard. Default false.'),
    },
  },
  async ({ calendarId, eventId, allow_user_owned }) => {
    const cal   = calClient();
    const calId = calendarId ?? 'primary';
    if (!allow_user_owned) {
      let desc = '';
      try {
        const e = await cal.events.get({ calendarId: calId, eventId });
        desc = String(e.data.description ?? '');
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ reason: 'fetch_failed', message: err?.message ?? String(err) }) }],
        };
      }
      const isAgent = RECON_MARKERS.some((m) => desc.includes(m));
      if (!isAgent) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({
            reason:  'not_agent_authored',
            message: `Refusing to delete event ${eventId} — description does not contain an agent-author marker. Pass allow_user_owned=true to override.`,
            eventId,
          }) }],
        };
      }
    } else {
      process.stderr.write(`[mcp-google-calendar] delete_event allow_user_owned=true accepted for ${eventId}\n`);
    }
    try {
      await cal.events.delete({ calendarId: calId, eventId });
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ reason: 'delete_failed', message: err?.message ?? String(err), eventId }) }],
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, eventId }) }] };
  },
);

// ---- purge_self_authored_events ------------------------------------------
//
// RECONCILER PRIMITIVE (Travis 2026-05-12).
//
// "Every time I say to rebuild the week, the expected result is that a
// new DAG will be created and the calendar entries should reflect that."
//
// Without this tool, "rebuild" can only add, never replace — the
// calendar drifts further from the agent's intended state every time.
// This tool implements the destructive half of the reconciler: scope
// is HARD-CONSTRAINED to events the agent itself authored, identified
// by the description marker the agent already stamps on every block.
//
// Safety rails (all enforced server-side, NOT just by the agent):
//   1. We MERGE-filter on the description marker before deleting. A
//      real user-created meeting or a Google Calendar invite without
//      that marker is NEVER touched, period.
//   2. The marker must literally appear in description — substring
//      match. Empty / null descriptions never qualify.
//   3. Cancelled events are skipped (already deleted on Google's side).
//   4. The result lists every deleted event so the agent can show the
//      user what was cleared.
//
// This is destructive but the destruction is bounded to the agent's
// own output. Real meetings stay. Self-authored blocks get cleared so
// the next plan can write a fresh DAG.

const SELF_AUTHOR_MARKER = 'Source: Calendar agent optimisation';

server.registerTool(
  'purge_self_authored_events',
  {
    title: 'Delete the calendar-agent\'s own events in a window (for "rebuild")',
    description:
      'DESTRUCTIVE: deletes events the calendar agent itself created (events whose ' +
      'description contains "' + SELF_AUTHOR_MARKER + '") within [timeMin, timeMax]. ' +
      'Real meetings, invites, and any user-created events are NEVER touched — only ' +
      'self-authored optimisation blocks are eligible. Call this FIRST when the user ' +
      'asks to "rebuild" / "start over" / "reset" / "replan" their week, then plan + ' +
      'create the new DAG. Returns the count and list of deleted events for audit.',
    inputSchema: {
      calendarId: z.string().optional().describe('Calendar id. Default: "primary".'),
      timeMin:    z.string().describe('ISO 8601 lower bound for the purge window (inclusive).'),
      timeMax:    z.string().describe('ISO 8601 upper bound for the purge window (exclusive).'),
      dry_run:    z.boolean().optional().describe('When true, returns what WOULD be deleted without actually deleting. Default false.'),
    },
  },
  async ({ calendarId, timeMin, timeMax, dry_run }) => {
    const cal   = calClient();
    const calId = calendarId ?? 'primary';
    const lo    = new Date(timeMin);
    const hi    = new Date(timeMax);
    if (!Number.isFinite(lo.getTime()) || !Number.isFinite(hi.getTime()) || hi.getTime() <= lo.getTime()) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ reason: 'invalid_range', message: `bad timeMin/timeMax: ${timeMin} → ${timeMax}` }) }],
      };
    }

    const probe = await cal.events.list({
      calendarId:   calId,
      timeMin:      lo.toISOString(),
      timeMax:      hi.toISOString(),
      singleEvents: true,
      orderBy:      'startTime',
      maxResults:   250,
    });
    const candidates = (probe.data.items ?? []).filter((e) => {
      if (e.status === 'cancelled') return false;
      const desc = e.description ?? '';
      return desc.includes(SELF_AUTHOR_MARKER);
    });

    const summary = candidates.map((e) => ({
      id:      e.id,
      summary: e.summary ?? '',
      start:   e.start?.dateTime ?? e.start?.date ?? null,
      end:     e.end?.dateTime   ?? e.end?.date   ?? null,
    }));

    if (dry_run || candidates.length === 0) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            window:  { timeMin, timeMax },
            dry_run: !!dry_run,
            deleted: 0,
            wouldDelete: candidates.length,
            events:  summary,
          }),
        }],
      };
    }

    let deleted = 0;
    const failures: Array<{ id: string; error: string }> = [];
    for (const ev of candidates) {
      if (!ev.id) continue;
      try {
        await cal.events.delete({ calendarId: calId, eventId: ev.id });
        deleted += 1;
      } catch (err: any) {
        failures.push({ id: ev.id, error: err?.message ?? String(err) });
      }
    }
    process.stderr.write(`[mcp-google-calendar] purge_self_authored_events window=${timeMin}..${timeMax} deleted=${deleted} failed=${failures.length}\n`);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          window:   { timeMin, timeMax },
          dry_run:  false,
          deleted,
          failures,
          events:   summary,
        }),
      }],
    };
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
