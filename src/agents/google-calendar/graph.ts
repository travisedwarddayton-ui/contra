/**
 * gcal-agent — Google Calendar integration agent (Phase 3d).
 *
 * Like gmail-agent, leverages Contra's EXISTING Google OAuth flow — the user
 * does NOT do a separate OAuth dance for calendar. The same EmailAccount /
 * OAuthToken pair powers gmail-agent and gcal-agent (the calendar.readonly
 * scope is added during /auth/google?mode=add-google-service for the user's
 * Gmail account).
 *
 * Subgraphs:
 *   connect              — refresh token, register mcp-google-calendar stdio
 *   refresh              — list_events for the next 7 days, project to
 *                          CanonicalCalendarEvent, persist via persistCalendarEvents
 *   list_upcoming        — callable subgraph for other agents (e.g. cashflow's
 *                          deliveries, future shift-planner)
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  callToolForTenant,
  listToolsForTenant,
  removeTenantMcpServer,
  readTenantMcporterConfig,
  writeTenantMcporterConfig,
} from '../../core/agents/mcp.js';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import { listAccountsByTenant } from '../../core/email-accounts.js';
import { getValidAccessToken } from '../../core/oauth-refresh.js';
import { persistCalendarEvents } from '../../core/canonical/persist-calendar.js';
import type {
  CanonicalCalendarEvent,
  CanonicalAttendee,
  AttendeeResponse,
} from '../../core/canonical/calendar.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const GCAL_AGENT_ID        = makeAgentId('gcal-agent');
export const GCAL_MCP_SERVER_NAME = 'google_calendar';

function gcalMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.GCAL_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.GCAL_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/google-calendar/server.js')] };
}

// ---------------------------------------------------------------------------
// Token plumbing — refresh + rewrite mcporter env so next stdio spawn is fresh
// ---------------------------------------------------------------------------

/**
 * Pick the tenant's primary Google account. Same logic as gmail-agent —
 * tokens are issued against an EmailAccount even though we use them for
 * Calendar (Google's OAuth is per-user, scope-grouped).
 */
async function pickPrimaryGoogleAccountId(tenantId: TenantId): Promise<string | null> {
  const accounts = await listAccountsByTenant(tenantId);
  const gmail = accounts.find(a => a.provider === 'gmail' && a.isConnected && !a.needsReauth);
  return gmail?.accountId ?? null;
}

async function ensureFreshTokenInMcpConfig(tenantId: TenantId): Promise<{ ok: true; accountId: string } | { ok: false; reason: string }> {
  const accountId = await pickPrimaryGoogleAccountId(tenantId);
  if (!accountId) return { ok: false, reason: 'No connected Google account for tenant — sign in via /auth/google or add a Gmail inbox first.' };

  let token: string;
  try {
    token = await getValidAccessToken(tenantId, accountId);
  } catch (err: any) {
    return { ok: false, reason: `Google token refresh failed: ${err?.message ?? err}` };
  }

  const cmd = gcalMcpStdioCommand();
  const cfg = await readTenantMcporterConfig(tenantId);
  cfg.mcpServers[GCAL_MCP_SERVER_NAME] = {
    command: cmd.command,
    args:    cmd.args,
    transport: 'stdio',
    env: {
      GCAL_ACCESS_TOKEN: token,
    },
  };
  await writeTenantMcporterConfig(tenantId, cfg);
  return { ok: true, accountId };
}

// ===========================================================================
// CONNECT
// ===========================================================================

const ConnectState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  result:   Annotation<{
    status:    'connected' | 'oauth-required' | 'error';
    tools?:    Array<{ name: string; description?: string }>;
    authUrl?:  string;
    accountId?: string;
    message?:  string;
  } | null>({ default: () => null, reducer: (_, v) => v }),
});

const connectGraphBuilder = new StateGraph(ConnectState)
  .addNode('ensure-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) {
      return {
        result: {
          status:  'oauth-required' as const,
          // Same endpoint as gmail-agent — adding the calendar.readonly scope
          // happens via /auth/google?mode=add-google-service&service=calendar.
          authUrl: '/auth/google',
          message: r.reason,
        },
      };
    }
    return {
      result: { status: 'connected' as const, accountId: r.accountId },
    };
  })
  .addNode('verify', async (state) => {
    if (state.result?.status !== 'connected') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, GCAL_MCP_SERVER_NAME);
      return {
        result: {
          ...state.result,
          tools: tools.map(t => ({ name: t.name, description: t.description })),
        },
      };
    } catch (err: any) {
      return {
        result: {
          status:  'error' as const,
          message: `Google Calendar probe failed: ${err?.message ?? err}`,
        },
      };
    }
  })
  .addEdge(START, 'ensure-token')
  .addEdge('ensure-token', 'verify')
  .addEdge('verify', END);

export async function invokeConnect(tenantId: TenantId): Promise<{
  status:    'connected' | 'oauth-required' | 'error';
  tools?:    Array<{ name: string; description?: string }>;
  authUrl?:  string;
  accountId?: string;
  message?:  string;
}> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: GCAL_AGENT_ID,
    graph:   compiled,
    input:   { tenantId },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}

// ===========================================================================
// LIST UPCOMING — callable subgraph (used by other agents + REFRESH)
// ===========================================================================

const ListUpcomingState = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  windowDays:  Annotation<number>({ default: () => 7, reducer: (_, v) => v }),
  calendarId:  Annotation<string>({ default: () => 'primary', reducer: (_, v) => v }),
  accountId:   Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  rawEvents:   Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  events:      Annotation<CanonicalCalendarEvent[]>({ default: () => [], reducer: (_, v) => v }),
  needsReauth: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const listUpcomingBuilder = new StateGraph(ListUpcomingState)
  .addNode('refresh-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) return { needsReauth: true };
    return { accountId: r.accountId };
  })
  .addNode('list', async (state) => {
    if (state.needsReauth) return {};
    const now = new Date();
    const max = new Date(now.getTime() + state.windowDays * 24 * 60 * 60_000);
    try {
      const r: any = await callToolForTenant(
        state.tenantId,
        GCAL_MCP_SERVER_NAME,
        'list_events',
        {
          calendarId: state.calendarId,
          timeMin:    now.toISOString(),
          timeMax:    max.toISOString(),
          limit:      100,
        },
      );
      return { rawEvents: extractJsonFromMcpResult(r) };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  .addNode('canonicalize', async (state) => {
    const events = state.rawEvents
      .map(e => projectGcalEventToCanonical(e, state.accountId))
      .filter((e): e is CanonicalCalendarEvent => e !== null);
    return { events };
  })
  .addNode('persist', async (state) => {
    if (state.events.length === 0) return {};
    const r = await persistCalendarEvents({ tenantId: state.tenantId, events: state.events });
    console.log(`[gcal-agent] persisted: ${r.eventsWritten} events, ${r.edgesWritten} edges`);
    return {};
  })
  .addEdge(START, 'refresh-token')
  .addConditionalEdges('refresh-token', (s) => (s.needsReauth ? END : 'list'))
  .addConditionalEdges('list', (s) => (s.needsReauth ? END : 'canonicalize'))
  .addEdge('canonicalize', 'persist')
  .addEdge('persist', END);

export async function invokeListUpcoming(
  tenantId:   TenantId,
  windowDays: number = 7,
  calendarId: string = 'primary',
): Promise<{
  events:      CanonicalCalendarEvent[];
  needsReauth: boolean;
}> {
  const compiled = await compileFor(tenantId, listUpcomingBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: GCAL_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, windowDays, calendarId },
  });
  const final = result as { events: CanonicalCalendarEvent[]; needsReauth: boolean };
  return {
    events:      final.events ?? [],
    needsReauth: final.needsReauth ?? false,
  };
}

// ===========================================================================
// REFRESH — scheduled sync (next 7 days)
// ===========================================================================

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const r = await invokeListUpcoming(tenantId, 7, 'primary');
  if (r.needsReauth) {
    console.warn(`[gcal-agent] refresh: needs reauth for tenant ${tenantId}`);
  }
  return { count: r.events.length, needsReauth: r.needsReauth };
}

// ===========================================================================
// CREATE EVENT — proxy through mcp create_event tool
// ===========================================================================

export async function invokeCreateEvent(
  tenantId: TenantId,
  args: {
    calendarId?: string;
    summary:     string;
    description?: string;
    location?:   string;
    start:       string;   // ISO 8601
    end:         string;   // ISO 8601
    timeZone?:   string;
    attendees?:  string[];
  },
): Promise<{ id: string; htmlLink: string | null; status: string }> {
  const r = await ensureFreshTokenInMcpConfig(tenantId);
  if (!r.ok) throw new Error(`Cannot create event: ${r.reason}`);
  const result: any = await callToolForTenant(
    tenantId,
    GCAL_MCP_SERVER_NAME,
    'create_event',
    args,
  );
  const parsed = extractFirstJsonObjectFromMcpResult(result);
  if (!parsed?.id) throw new Error('create_event returned no id');
  return {
    id:       String(parsed.id),
    htmlLink: parsed.htmlLink ?? null,
    status:   String(parsed.status ?? 'confirmed'),
  };
}

// ===========================================================================
// APPLY WEEK PLAN — write each plan.block to Google Calendar
// ===========================================================================
//
// Travis 2026-05-12 reconciler: rebuild = fresh DAG, calendar reflects it.
// This is the WRITE half. Reads a stored CanonicalWeekPlan from Mongo,
// iterates blocks (already validated by planWeek), and creates one
// Google Calendar event per block using the existing conflict-checked
// invokeCreateEvent path. Block.status is flipped to 'written' on
// success or 'conflicted' if the server-side gate refuses.
//
// Idempotent across re-runs: a block with status='written' and a
// non-null eventId is SKIPPED on subsequent applies (the user can edit
// the event in Google Calendar without losing their changes on the
// next apply).

import { getTenantDb } from '../../core/db/mongo.js';
import type { CanonicalWeekPlan, CanonicalWeekBlock } from '../../core/canonical/week-plan.js';

export interface ApplyWeekPlanResult {
  planId:      string;
  written:     number;
  skipped:     number;     // already had eventId
  conflicted:  number;     // server-side conflict gate refused
  failed:      number;
  /** Per-block detail for the agent to render. */
  perBlock:    Array<{
    blockId: string;
    title:   string;
    outcome: 'written' | 'skipped' | 'conflicted' | 'failed';
    eventId: string | null;
    reason?: string;
  }>;
}

export async function invokeApplyWeekPlan(
  tenantId: TenantId,
  planId: string,
): Promise<ApplyWeekPlanResult> {
  const db = await getTenantDb(tenantId);
  const planDoc = await db.collection('week_plans').findOne(
    { planId },
    { projection: { _id: 0 } },
  ) as unknown as CanonicalWeekPlan | null;
  if (!planDoc) throw new Error(`apply_week_plan: planId ${planId} not found`);

  const perBlock: ApplyWeekPlanResult['perBlock'] = [];
  let written = 0, skipped = 0, conflicted = 0, failed = 0;

  // Sort blocks by start so dependency-ordered blocks land in order
  // (the planner already validated dep_order; this just keeps the log
  // readable and the Google Calendar audit trail chronological).
  const ordered = [...planDoc.blocks].sort(
    (a, b) => new Date(a.startISO).getTime() - new Date(b.startISO).getTime(),
  );

  for (const block of ordered) {
    if (block.status === 'written' && block.eventId) {
      skipped += 1;
      perBlock.push({ blockId: block.blockId, title: block.title, outcome: 'skipped', eventId: block.eventId });
      continue;
    }
    try {
      const created = await invokeCreateEvent(tenantId, {
        summary:     block.title,
        description: block.description,
        start:       block.startISO,
        end:         block.endISO,
      });
      written += 1;
      perBlock.push({ blockId: block.blockId, title: block.title, outcome: 'written', eventId: created.id });
      await db.collection('week_plans').updateOne(
        { planId, 'blocks.blockId': block.blockId },
        { $set: { 'blocks.$.status': 'written', 'blocks.$.eventId': created.id } },
      );
    } catch (err: any) {
      // The MCP layer wraps tool errors as { isError, content: [...] }
      // and callToolForTenant doesn't throw — but invokeCreateEvent
      // throws when it can't parse the result. Detect a conflict via
      // the error message shape.
      const msg = String(err?.message ?? err);
      if (/reason["':\s]+conflict/i.test(msg) || /conflict/i.test(msg)) {
        conflicted += 1;
        perBlock.push({ blockId: block.blockId, title: block.title, outcome: 'conflicted', eventId: null, reason: msg });
        await db.collection('week_plans').updateOne(
          { planId, 'blocks.blockId': block.blockId },
          { $set: { 'blocks.$.status': 'conflicted' } },
        );
      } else {
        failed += 1;
        perBlock.push({ blockId: block.blockId, title: block.title, outcome: 'failed', eventId: null, reason: msg });
        await db.collection('week_plans').updateOne(
          { planId, 'blocks.blockId': block.blockId },
          { $set: { 'blocks.$.status': 'skipped' } },
        );
      }
    }
  }

  if (written > 0) {
    await db.collection('week_plans').updateOne(
      { planId },
      { $set: { status: 'applied' } },
    );
  }

  console.log(`[gcal-agent] applied plan=${planId} written=${written} skipped=${skipped} conflicted=${conflicted} failed=${failed}`);
  return { planId, written, skipped, conflicted, failed, perBlock };
}

// ===========================================================================
// DISCONNECT
// ===========================================================================

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, GCAL_MCP_SERVER_NAME);
  console.log(`[gcal-agent] disconnected for tenant ${tenantId}`);
}

// ---------------------------------------------------------------------------
// Helpers — Google Calendar event → CanonicalCalendarEvent
// ---------------------------------------------------------------------------

function extractJsonFromMcpResult(result: any): any[] {
  if (!result) return [];
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text);
          if (Array.isArray(parsed)) return parsed;
        } catch {/* ignore */}
      }
    }
  }
  if (Array.isArray(result)) return result;
  return [];
}

function extractFirstJsonObjectFromMcpResult(result: any): any {
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try { return JSON.parse(part.text); } catch {/* ignore */}
      }
    }
  }
  return null;
}

function mapAttendeeResponse(s?: string | null): AttendeeResponse {
  switch ((s ?? '').toLowerCase()) {
    case 'accepted':    return 'accepted';
    case 'declined':    return 'declined';
    case 'tentative':   return 'tentative';
    case 'needsaction': return 'needsAction';
    default:            return 'needsAction';
  }
}

function detectMeetingProvider(raw: any): { url: string | null; provider: string | null } {
  // Google Meet via hangoutLink (legacy) or conferenceData (modern)
  if (typeof raw.hangoutLink === 'string' && raw.hangoutLink) {
    return { url: raw.hangoutLink, provider: 'google_meet' };
  }
  const cd = raw.conferenceData;
  if (cd?.entryPoints && Array.isArray(cd.entryPoints)) {
    const video = cd.entryPoints.find((p: any) => p.entryPointType === 'video');
    if (video?.uri) {
      const solution = String(cd?.conferenceSolution?.name ?? cd?.conferenceSolution?.key?.type ?? '').toLowerCase();
      const provider = solution.includes('meet')  ? 'google_meet'
                     : solution.includes('zoom')  ? 'zoom'
                     : solution.includes('teams') ? 'teams'
                     : 'other';
      return { url: video.uri, provider };
    }
  }
  // Fall back to scanning location/description for known patterns
  const loc = String(raw.location ?? '');
  if (/zoom\.us\//i.test(loc))             return { url: loc, provider: 'zoom' };
  if (/teams\.microsoft\.com\//i.test(loc)) return { url: loc, provider: 'teams' };
  if (/meet\.google\.com\//i.test(loc))     return { url: loc, provider: 'google_meet' };
  return { url: null, provider: null };
}

function projectGcalEventToCanonical(raw: any, accountId: string): CanonicalCalendarEvent | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  const calendarId = String(raw.calendarId ?? 'primary');

  // Google returns either { dateTime, timeZone } (timed) or { date } (all-day)
  const startsAt = raw.start?.dateTime ? new Date(raw.start.dateTime)
                 : raw.start?.date     ? new Date(`${raw.start.date}T00:00:00Z`)
                 : null;
  const endsAt   = raw.end?.dateTime   ? new Date(raw.end.dateTime)
                 : raw.end?.date       ? new Date(`${raw.end.date}T23:59:59Z`)
                 : null;
  if (!startsAt || !endsAt) return null;

  const isAllDay = !raw.start?.dateTime && !!raw.start?.date;
  const recurrence: string[] = Array.isArray(raw.recurrence) ? raw.recurrence : [];
  const rrule = recurrence.find(r => typeof r === 'string' && r.startsWith('RRULE:')) ?? null;

  const meeting = detectMeetingProvider(raw);

  const attendees: CanonicalAttendee[] = Array.isArray(raw.attendees)
    ? raw.attendees.map((a: any) => ({
        email:       String(a.email ?? ''),
        name:        a.displayName ? String(a.displayName) : null,
        response:    mapAttendeeResponse(a.responseStatus),
        isOrganizer: !!a.organizer,
        isOptional:  !!a.optional,
      })).filter((a: CanonicalAttendee) => a.email)
    : [];

  return {
    eventId:          `gcal:${calendarId}:${raw.id}`,
    providerEventId:  String(raw.id),
    calendarId,
    accountId,
    source:           'gcal',
    iCalUID:          raw.iCalUID ?? null,
    title:            String(raw.summary ?? '(no title)'),
    description:      raw.description ? String(raw.description) : null,
    location:         raw.location ? String(raw.location) : null,
    startsAt,
    endsAt,
    isAllDay,
    timezone:         raw.timeZone ?? raw.start?.timeZone ?? null,
    isRecurring:      !!rrule || !!raw.recurringEventId,
    recurrenceRule:   rrule,
    recurringEventId: raw.recurringEventId ?? null,
    organizerEmail:   raw.organizer?.email ?? null,
    organizerName:    raw.organizer?.displayName ?? null,
    attendees,
    attendeeCount:    attendees.length,
    meetingUrl:       meeting.url,
    meetingProvider:  meeting.provider,
    status:           (raw.status === 'cancelled' || raw.status === 'tentative') ? raw.status : 'confirmed',
    visibility:       (['public', 'private', 'confidential'] as const).includes(raw.visibility)
                      ? raw.visibility
                      : 'default',
    createdAt:        raw.created ? new Date(raw.created) : null,
    updatedAt:        raw.updated ? new Date(raw.updated) : null,
    htmlLink:         raw.htmlLink ?? null,
  };
}
