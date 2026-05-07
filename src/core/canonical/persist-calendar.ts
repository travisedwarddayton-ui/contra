/**
 * Calendar event persistence — Google Calendar / MS Calendar events.
 *
 * Aligns with canonical/calendar.ts and writes to:
 *   - Mongo `calendar_events` collection
 *   - FalkorDB :CalendarEvent nodes
 *
 * Edges produced (when an account row exists):
 *   (:EmailAccount)-[:OWNS_EVENT]->(:CalendarEvent)
 *
 * Per-attendee :Contact derivation is intentionally deferred until we have a
 * reason to pull on it; for now we keep the rich attendee list in Mongo only.
 */

import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type { CanonicalCalendarEvent } from './calendar.js';

export interface PersistCalendarResult {
  eventsWritten: number;
  edgesWritten:  number;
}

export async function persistCalendarEvents(opts: {
  tenantId: TenantId;
  events:   CanonicalCalendarEvent[];
}): Promise<PersistCalendarResult> {
  const { tenantId, events } = opts;
  if (events.length === 0) return { eventsWritten: 0, edgesWritten: 0 };

  const db = await getTenantDb(tenantId);

  // ── 1. Mongo: calendar_events ─────────────────────────────────────────
  await db.collection('calendar_events').bulkWrite(
    events.map(e => ({
      updateOne: {
        filter: { eventId: e.eventId },
        update: { $set: e },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  // ── 2. FalkorDB: MERGE :CalendarEvent nodes ───────────────────────────
  await graphWrite(
    tenantId,
    `UNWIND $evts AS e
     MERGE (ev:CalendarEvent { eventId: e.eventId })
     SET ev.calendarId      = e.calendarId,
         ev.accountId       = e.accountId,
         ev.source          = e.source,
         ev.title           = e.title,
         ev.location        = e.location,
         ev.startsAt        = e.startsAt,
         ev.endsAt          = e.endsAt,
         ev.isAllDay        = e.isAllDay,
         ev.timezone        = e.timezone,
         ev.isRecurring     = e.isRecurring,
         ev.organizerEmail  = e.organizerEmail,
         ev.attendeeCount   = e.attendeeCount,
         ev.meetingProvider = e.meetingProvider,
         ev.status          = e.status,
         ev.visibility      = e.visibility,
         ev.htmlLink        = e.htmlLink`,
    {
      evts: events.map(e => ({
        eventId:        e.eventId,
        calendarId:     e.calendarId,
        accountId:      e.accountId,
        source:         e.source,
        title:          e.title,
        location:       e.location,
        startsAt:       e.startsAt.toISOString(),
        endsAt:         e.endsAt.toISOString(),
        isAllDay:       e.isAllDay,
        timezone:       e.timezone,
        isRecurring:    e.isRecurring,
        organizerEmail: e.organizerEmail,
        attendeeCount:  e.attendeeCount,
        meetingProvider: e.meetingProvider,
        status:         e.status,
        visibility:     e.visibility,
        htmlLink:       e.htmlLink,
      })),
    },
  );

  // ── 3. Edges: (:EmailAccount)-[:OWNS_EVENT]->(:CalendarEvent) ─────────
  // The EmailAccount node is created at email-account-create time. If it
  // doesn't exist (e.g. event ingested before any email sync ran), MATCH
  // will simply find nothing and the MERGE is a no-op for that pair.
  await graphWrite(
    tenantId,
    `UNWIND $pairs AS pair
     MATCH (acc:EmailAccount { accountId: pair.accountId })
     MATCH (ev:CalendarEvent { eventId:   pair.eventId   })
     MERGE (acc)-[:OWNS_EVENT]->(ev)`,
    { pairs: events.map(e => ({ accountId: e.accountId, eventId: e.eventId })) },
  );

  return {
    eventsWritten: events.length,
    edgesWritten:  events.length,
  };
}
