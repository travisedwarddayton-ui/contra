/**
 * Google Calendar connector
 *
 * Uses the tenant's primary Google OAuth token (Gmail account). Scope
 * `calendar.readonly` is granted when the user connects Google Calendar
 * via the `add-google-service` OAuth flow.
 *
 * Canonical mapping (WP-follow-up): CanonicalCalendarEvent (new entity).
 */

import { getValidAccessToken } from '../../../core/oauth-refresh.js';
import { listAccountsByTenant } from '../../../core/email-accounts.js';

const CAL_BASE = 'https://www.googleapis.com/calendar/v3';

async function calGet(path: string, accessToken: string): Promise<any> {
  const res = await fetch(`${CAL_BASE}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) throw new Error('Google Calendar: token expired or missing scope');
  if (!res.ok) throw new Error(`Google Calendar ${res.status} on ${path}`);
  return res.json();
}

async function firstGmailAccountId(tenantId: string): Promise<string | null> {
  const accounts = (await listAccountsByTenant(tenantId))
    .filter(a => a.provider === 'gmail' && a.isConnected);
  return accounts[0]?.accountId ?? null;
}

export async function syncGoogleCalendar(
  tenantId: string,
): Promise<{ written: number; embedded: number }> {
  const accountId = await firstGmailAccountId(tenantId);
  if (!accountId) throw new Error('Google Calendar requires a connected Gmail account for auth');

  const token = await getValidAccessToken(tenantId, accountId);

  // Probe: list primary calendar's upcoming events
  const events = await calGet(
    `/calendars/primary/events?maxResults=25&orderBy=startTime&singleEvents=true&timeMin=${encodeURIComponent(new Date().toISOString())}`,
    token,
  ).catch(() => ({ items: [] }));

  console.log(`[google_calendar] tenant=${tenantId} probe: events=${events?.items?.length ?? 0}`);

  // TODO WP-gcal-ingest
  return { written: 0, embedded: 0 };
}
