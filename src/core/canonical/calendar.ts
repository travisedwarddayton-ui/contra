/**
 * Canonical Calendar Event — source-agnostic shape used by gcal-agent and
 * future ms-calendar-agent / apple-calendar-agent.
 *
 * Storage:
 *   MongoDB:   `calendar_events` collection (per tenant) — full record
 *   FalkorDB:  :CalendarEvent nodes
 *   Edges:
 *     (:Account)-[:OWNS_EVENT]->(:CalendarEvent)        // future
 *     (:CalendarEvent)-[:ATTENDS]->(:Contact)            // future (per-attendee)
 *     (:Email)-[:TRIGGERED]->(:CalendarEvent)            // future (extraction)
 *
 * Identity convention: eventId = `<source>:<calendarId>:<providerEventId>`
 * (e.g. 'gcal:primary:abc123').
 */

export type CalendarSource =
  | 'gcal'      // Google Calendar
  | 'ms_cal'    // Microsoft 365 Calendar
  | 'icloud';   // Apple Calendar (future)

export type AttendeeResponse =
  | 'accepted'
  | 'declined'
  | 'tentative'
  | 'needsAction';

export interface CanonicalAttendee {
  email:        string;
  name:         string | null;
  response:     AttendeeResponse;
  isOrganizer:  boolean;
  isOptional:   boolean;
}

export interface CanonicalCalendarEvent {
  // ── Identity ───────────────────────────────────────────────────────────
  eventId:       string;          // PK — `<source>:<calendarId>:<providerEventId>`
  providerEventId: string;        // raw id from provider
  calendarId:    string;          // 'primary' or shared calendar id
  accountId:     string;          // EmailAccount that owns this calendar
  source:        CalendarSource;

  // ── Identity (provider helpers) ────────────────────────────────────────
  iCalUID:       string | null;   // RFC 5545 UID — stable across calendars

  // ── Content ────────────────────────────────────────────────────────────
  title:         string;
  description:   string | null;
  location:      string | null;   // free-text venue or virtual link

  // ── Temporal ───────────────────────────────────────────────────────────
  startsAt:      Date;
  endsAt:        Date;
  isAllDay:      boolean;
  timezone:      string | null;   // IANA name (e.g. 'Europe/Madrid')

  // ── Recurrence ─────────────────────────────────────────────────────────
  isRecurring:        boolean;
  recurrenceRule:     string | null;     // RRULE form
  recurringEventId:   string | null;     // for instances of a recurring series

  // ── Attendees ──────────────────────────────────────────────────────────
  organizerEmail:     string | null;
  organizerName:      string | null;
  attendees:          CanonicalAttendee[];
  attendeeCount:      number;

  // ── Conferencing ───────────────────────────────────────────────────────
  meetingUrl:         string | null;     // Hangouts / Zoom / Teams etc.
  meetingProvider:    string | null;     // 'google_meet' | 'zoom' | 'teams' | …

  // ── Status / metadata ──────────────────────────────────────────────────
  status:        'confirmed' | 'tentative' | 'cancelled';
  visibility:    'default' | 'public' | 'private' | 'confidential';
  createdAt:     Date | null;
  updatedAt:     Date | null;
  htmlLink:      string | null;          // direct URL to event in provider UI
}
