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
import type { CanonicalWeekPlan } from '../../core/canonical/week-plan.js';
import { reconcileWeek, type ExistingCalendarEvent } from '../calendar/reconcile-week.js';

export interface ReconcileWeekResult {
  planId:    string;
  /** Counts. The user-visible truth — these are the only numbers the
   *  chat should report. Per Travis 2026-05-12: outcome is the
   *  metric, not internal structure. */
  created:   number;
  deleted:   number;
  kept:      number;
  preserved: number;
  failed:    number;
  /** Per-event detail for the agent to render. */
  events: Array<{
    action:  'created' | 'deleted' | 'kept' | 'failed';
    title:   string;
    startISO: string;
    eventId: string | null;
    reason?: string;
  }>;
}

/**
 * Reconcile a WeekPlan target against the live calendar.
 *
 * Travis 2026-05-12: "the outcome is the purpose of the plan, it
 * seems the plan is bad." This is the apply step that makes the plan
 * a real engineering act:
 *
 *   1. Read every event in [weekStart, weekEnd] on Google Calendar.
 *   2. Compute diff = reconcileWeek({existing, target: plan.blocks}).
 *   3. DELETE each diff.toDelete via the marker-guarded delete_event
 *      MCP tool (server-side re-verifies the marker — defense in
 *      depth, NEVER touches user-owned events).
 *   4. CREATE each diff.toCreate via the conflict-checked create_event
 *      MCP tool.
 *   5. Refresh the Mongo `calendar_events` mirror so the UI doesn't
 *      lag behind Google by 15 minutes.
 *   6. Flip the WeekPlan status to 'applied'.
 *
 * Returns per-event outcomes. The chat must report ONLY these
 * counts; the calendar after this call EQUALS plan.blocks ∪
 * user-owned events.
 */
export async function invokeReconcileWeek(
  tenantId: TenantId,
  planId: string,
): Promise<ReconcileWeekResult> {
  const db = await getTenantDb(tenantId);
  const planDoc = await db.collection('week_plans').findOne(
    { planId },
    { projection: { _id: 0 } },
  ) as unknown as CanonicalWeekPlan | null;
  if (!planDoc) throw new Error(`reconcile_week: planId ${planId} not found`);

  // 1. Refresh the access token before any Google call.
  const tok = await ensureFreshTokenInMcpConfig(tenantId);
  if (!tok.ok) throw new Error(`reconcile_week: ${tok.reason}`);

  // 2. List every event in the target window. Use the MCP list_events
  //    tool so the access token + auth shape match every other call.
  const listRaw: any = await callToolForTenant(
    tenantId,
    GCAL_MCP_SERVER_NAME,
    'list_events',
    {
      calendarId: 'primary',
      timeMin:    planDoc.weekStartISO,
      timeMax:    planDoc.weekEndISO,
      limit:      250,
    },
  );
  const listJson = extractJsonFromMcpResult(listRaw);
  const existing: ExistingCalendarEvent[] = listJson.map((e: any) => ({
    eventId:     String(e.id),
    title:       String(e.summary ?? ''),
    description: e.description ?? null,
    startISO:    e.start?.dateTime ?? e.start?.date ?? '',
    endISO:      e.end?.dateTime   ?? e.end?.date   ?? '',
  }));

  // 3. Compute the diff. Pure function.
  const diff = reconcileWeek({ existing, target: planDoc.blocks });

  const events: ReconcileWeekResult['events'] = [];
  let created = 0, deleted = 0, kept = 0, failed = 0;

  // 4. DELETE pass. Each delete goes through the marker-guarded
  //    delete_event MCP tool — server-side re-verifies the marker so
  //    a buggy diff can never touch user-owned events.
  for (const ev of diff.toDelete) {
    try {
      const r: any = await callToolForTenant(
        tenantId,
        GCAL_MCP_SERVER_NAME,
        'delete_event',
        { calendarId: 'primary', eventId: ev.eventId },
      );
      if (r?.isError) {
        const reason = extractFirstJsonObjectFromMcpResult(r)?.reason ?? 'unknown';
        failed += 1;
        events.push({ action: 'failed', title: ev.title, startISO: ev.startISO, eventId: ev.eventId, reason: `delete failed: ${reason}` });
      } else {
        deleted += 1;
        events.push({ action: 'deleted', title: ev.title, startISO: ev.startISO, eventId: ev.eventId });
        // Mirror invalidation — drop the deleted row from Mongo so the
        // UI doesn't show it for the next 15 minutes.
        await db.collection('calendar_events').deleteOne({ eventId: ev.eventId });
      }
    } catch (err: any) {
      failed += 1;
      events.push({ action: 'failed', title: ev.title, startISO: ev.startISO, eventId: ev.eventId, reason: `delete threw: ${err?.message ?? err}` });
    }
  }

  // 5. CREATE pass. Each create goes through the conflict-gated
  //    create_event tool — should never trip the gate now because all
  //    overlapping agent-owned events were deleted above, but the
  //    gate stays in place as backstop for races + user-owned overlap.
  for (const blk of diff.toCreate) {
    try {
      const result: any = await callToolForTenant(
        tenantId,
        GCAL_MCP_SERVER_NAME,
        'create_event',
        {
          summary:     blk.title,
          description: blk.description,
          start:       blk.startISO,
          end:         blk.endISO,
        },
      );
      if (result?.isError) {
        const parsed = extractFirstJsonObjectFromMcpResult(result);
        failed += 1;
        events.push({ action: 'failed', title: blk.title, startISO: blk.startISO, eventId: null, reason: `create refused: ${parsed?.reason ?? 'unknown'}` });
        await db.collection('week_plans').updateOne(
          { planId, 'blocks.blockId': blk.blockId },
          { $set: { 'blocks.$.status': 'conflicted' } },
        );
      } else {
        const parsed = extractFirstJsonObjectFromMcpResult(result);
        const newId = String(parsed?.id ?? '');
        created += 1;
        events.push({ action: 'created', title: blk.title, startISO: blk.startISO, eventId: newId });
        await db.collection('week_plans').updateOne(
          { planId, 'blocks.blockId': blk.blockId },
          { $set: { 'blocks.$.status': 'written', 'blocks.$.eventId': newId } },
        );
      }
    } catch (err: any) {
      failed += 1;
      events.push({ action: 'failed', title: blk.title, startISO: blk.startISO, eventId: null, reason: `create threw: ${err?.message ?? err}` });
    }
  }

  // 6. KEEP pass — already matched; nothing to do server-side, but
  //    record outcomes so the agent can show "kept 3 existing blocks".
  for (const { existing: e, target: blk } of diff.toKeep) {
    kept += 1;
    events.push({ action: 'kept', title: blk.title, startISO: blk.startISO, eventId: e.eventId });
    await db.collection('week_plans').updateOne(
      { planId, 'blocks.blockId': blk.blockId },
      { $set: { 'blocks.$.status': 'written', 'blocks.$.eventId': e.eventId } },
    );
  }

  // 7. Flip the plan status.
  await db.collection('week_plans').updateOne(
    { planId },
    { $set: { status: 'applied' } },
  );

  // 8. Trigger a fresh gcal sync so the Mongo mirror catches any
  //    Google-side state we didn't model locally. Fire-and-forget;
  //    the UI gets the deletes immediately via the targeted
  //    deleteOne calls above, and creates land via the next sync.
  invokeRefresh(tenantId).catch((err) =>
    console.warn(`[gcal-agent] post-reconcile refresh failed: ${err?.message ?? err}`),
  );

  console.log(`[gcal-agent] reconciled plan=${planId} created=${created} deleted=${deleted} kept=${kept} preserved=${diff.preserved.length} failed=${failed}`);
  return {
    planId,
    created,
    deleted,
    kept,
    preserved: diff.preserved.length,
    failed,
    events,
  };
}

/** Legacy alias — keeps `invokeApplyWeekPlan` callable from any code
 *  that hasn't been migrated yet. New code calls invokeReconcileWeek
 *  directly. */
export const invokeApplyWeekPlan = invokeReconcileWeek;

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
