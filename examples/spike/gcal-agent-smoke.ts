/**
 * Phase 3d smoke — gcal-agent structural + projection coverage.
 *
 * Fresh-tenant mode (no Google account):
 *   - invokeConnect returns 'oauth-required' pointing at /auth/google
 *   - module surface (invokeConnect / Refresh / ListUpcoming / CreateEvent / Disconnect)
 *
 * Persist mode (no live API):
 *   - persistCalendarEvents round-trips a synthetic CanonicalCalendarEvent
 *     to Mongo `calendar_events` AND :CalendarEvent graph nodes
 *
 * Live mode (when CONTRA_GCAL_LIVE_TENANT is set to a tenant that signed in
 * with Google + granted calendar.readonly scope):
 *   - connect succeeds, lists events, persists with edges back to EmailAccount
 *
 * Run:
 *   CONTRA_TENANT_ROOT=/tmp/contra-smoke-tenants npx tsx examples/spike/gcal-agent-smoke.ts
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as gcalAgent from '../../src/agents/google-calendar/graph.js';
import { tenantIdFromInternal } from '../../src/core/types/branded.js';
import {
  ensureIndexes,
  initTenantMongoDb,
  getMongoClient,
  tenantDbName,
  getTenantDb,
} from '../../src/core/db/mongo.js';
import { initTenantGraph, graphQuery } from '../../src/core/db/graph.js';
import { initTenantRedis, deleteTenantRedis } from '../../src/core/db/redis.js';
import { persistCalendarEvents } from '../../src/core/canonical/persist-calendar.js';
import type { CanonicalCalendarEvent } from '../../src/core/canonical/calendar.js';

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  ❌ ${msg}`); failures += 1; }
  else        { console.log( `  ✅ ${msg}`); }
}

async function provisionTenant() {
  const id = tenantIdFromInternal(randomUUID());
  await initTenantMongoDb(id);
  await initTenantGraph(id);
  await initTenantRedis(id);
  return id;
}

async function teardown(id: string): Promise<void> {
  const client = await getMongoClient();
  await client.db(tenantDbName(id)).dropDatabase();
  await deleteTenantRedis(tenantIdFromInternal(id));
}

async function main(): Promise<void> {
  console.log('━━━ Phase 3d smoke — gcal-agent ━━━\n');
  await ensureIndexes();
  process.env.GCAL_MCP_COMMAND_PATH ??= path.resolve('dist/mcp-servers/google-calendar/server.js');
  process.env.CONTRA_TENANT_ROOT    ??= '/tmp/contra-smoke-tenants';

  // ──────────────────────────────────────────────────────────────────────
  // [A] Fresh tenant — no Google account
  // ──────────────────────────────────────────────────────────────────────
  console.log('[A] Fresh tenant — gcal-agent.invokeConnect with no Google account');
  const T1 = await provisionTenant();
  console.log(`    T1 = ${T1}`);
  try {
    const r = await gcalAgent.invokeConnect(T1);
    console.log(`    → status=${r.status} message="${r.message ?? ''}"`);
    assert(r.status === 'oauth-required', `connect returns oauth-required (got ${r.status})`);
    assert(r.authUrl === '/auth/google',  `authUrl points at /auth/google (got: ${r.authUrl})`);
    assert((r.message ?? '').toLowerCase().includes('google'), `message mentions Google`);
  } finally {
    await teardown(T1);
  }
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [B] Module shape — same surface pattern as gmail-agent
  // ──────────────────────────────────────────────────────────────────────
  console.log('[B] Module shape — exports parity with gmail/outlook/toast');
  assert(typeof gcalAgent.invokeConnect       === 'function', 'invokeConnect exported');
  assert(typeof gcalAgent.invokeRefresh       === 'function', 'invokeRefresh exported');
  assert(typeof gcalAgent.invokeListUpcoming  === 'function', 'invokeListUpcoming exported');
  assert(typeof gcalAgent.invokeCreateEvent   === 'function', 'invokeCreateEvent exported');
  assert(typeof gcalAgent.invokeDisconnect    === 'function', 'invokeDisconnect exported');
  assert(gcalAgent.GCAL_AGENT_ID         === 'gcal-agent',          'GCAL_AGENT_ID branded value matches');
  assert(gcalAgent.GCAL_MCP_SERVER_NAME  === 'google_calendar',     'MCP server name is "google_calendar"');
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [C] persist-calendar round-trips a synthetic event
  // ──────────────────────────────────────────────────────────────────────
  console.log('[C] persist-calendar round-trip with a synthetic event');
  const T2 = await provisionTenant();
  console.log(`    T2 = ${T2}`);
  try {
    const event: CanonicalCalendarEvent = {
      eventId:          'gcal:primary:smoke-evt-1',
      providerEventId:  'smoke-evt-1',
      calendarId:       'primary',
      accountId:        'acct-smoke-1',
      source:           'gcal',
      iCalUID:          'smoke-uid-1@google.com',
      title:            'Smoke meeting with Luis',
      description:      'Discuss bakery delivery schedule',
      location:         'Calle Mayor 1, Madrid',
      startsAt:         new Date('2026-05-08T10:00:00+02:00'),
      endsAt:           new Date('2026-05-08T11:00:00+02:00'),
      isAllDay:         false,
      timezone:         'Europe/Madrid',
      isRecurring:      false,
      recurrenceRule:   null,
      recurringEventId: null,
      organizerEmail:   'travis@cao.com',
      organizerName:    'Travis Dayton',
      attendees: [
        { email: 'travis@cao.com', name: 'Travis Dayton', response: 'accepted',    isOrganizer: true,  isOptional: false },
        { email: 'luis@vendor.es', name: 'Luis Vendor',    response: 'needsAction', isOrganizer: false, isOptional: false },
      ],
      attendeeCount:    2,
      meetingUrl:       'https://meet.google.com/abc-defg-hij',
      meetingProvider:  'google_meet',
      status:           'confirmed',
      visibility:       'default',
      createdAt:        new Date('2026-05-01T09:00:00Z'),
      updatedAt:        new Date('2026-05-05T15:00:00Z'),
      htmlLink:         'https://www.google.com/calendar/event?eid=abc',
    };

    const r = await persistCalendarEvents({ tenantId: T2, events: [event] });
    console.log(`    persisted: events=${r.eventsWritten} edges=${r.edgesWritten}`);
    assert(r.eventsWritten === 1, 'one event written');

    const db = await getTenantDb(T2);
    const mongoEvents = await db.collection('calendar_events').countDocuments({ eventId: event.eventId });
    assert(mongoEvents === 1, 'event in mongo `calendar_events`');

    const graphEvents = (await graphQuery<{ n: number }>(T2,
      'MATCH (e:CalendarEvent { eventId: $id }) RETURN count(e) AS n', { id: event.eventId }))[0]?.n ?? 0;
    assert(graphEvents === 1, ':CalendarEvent node in graph');

    // No EmailAccount node exists → no OWNS_EVENT edge yet (safe MATCH no-op).
    // This is expected behaviour and documented in persist-calendar.ts.
    const owns = (await graphQuery<{ n: number }>(T2,
      'MATCH (:EmailAccount)-[r:OWNS_EVENT]->(:CalendarEvent { eventId: $id }) RETURN count(r) AS n',
      { id: event.eventId }))[0]?.n ?? 0;
    assert(owns === 0, 'no OWNS_EVENT edge without an EmailAccount node (expected)');

    // Verify schema-driven indexes exist on calendar_events
    const indexNames = (await db.collection('calendar_events').indexes()).map(i => i.name);
    console.log(`    calendar_events indexes: ${indexNames.join(', ')}`);
    assert(indexNames.some(n => n?.includes('eventId')), 'eventId index present');
    assert(indexNames.some(n => n?.includes('startsAt')), 'startsAt index present');
  } finally {
    await teardown(T2);
  }
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [D] Live tenant — opt-in
  // ──────────────────────────────────────────────────────────────────────
  const liveTenant = process.env.CONTRA_GCAL_LIVE_TENANT;
  if (liveTenant) {
    console.log(`[D] Live tenant ${liveTenant} — connect → list → persist`);
    const L = tenantIdFromInternal(liveTenant);
    const r = await gcalAgent.invokeConnect(L);
    console.log(`    connect → status=${r.status} accountId=${r.accountId ?? ''} tools=${r.tools?.length ?? 0}`);
    assert(r.status === 'connected',                                          'live tenant connects');
    assert((r.tools ?? []).some(t => t.name === 'list_events'),               'tools include list_events');
    assert((r.tools ?? []).some(t => t.name === 'list_calendars'),            'tools include list_calendars');

    const upcoming = await gcalAgent.invokeListUpcoming(L, 7, 'primary');
    console.log(`    list → ${upcoming.events.length} events, needsReauth=${upcoming.needsReauth}`);
    assert(!upcoming.needsReauth, 'list did not require reauth');

    const ev = await (await getTenantDb(L)).collection('calendar_events').countDocuments({ source: 'gcal' });
    console.log(`    mongo: ${ev} gcal events persisted`);
  } else {
    console.log('[D] SKIPPED — CONTRA_GCAL_LIVE_TENANT not set');
    console.log('     Set it to a tenant that has signed in with Google + calendar.readonly scope.');
  }
  console.log();

  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 3d gcal-agent verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
