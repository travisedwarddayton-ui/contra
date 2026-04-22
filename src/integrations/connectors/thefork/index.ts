/**
 * TheFork connector — reservations
 *
 * TheFork's Partner API is gated per-partner and the base URL is assigned
 * during partner onboarding. The connector reads apiKey + restaurantId from
 * the tenant's encrypted credential store; the partner-specific endpoint
 * is read from env (THEFORK_API_BASE) at sync time.
 *
 * Canonical mapping (WP-follow-up): CanonicalReservation (new entity).
 */

import { loadCredentials } from '../../../core/integration-credentials.js';

function base(): string {
  return process.env.THEFORK_API_BASE || 'https://partners.thefork.com/api';
}

async function forkGet(path: string, apiKey: string): Promise<any> {
  const res = await fetch(`${base()}${path}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
    },
  });
  if (res.status === 401 || res.status === 403) throw new Error('TheFork: unauthorized');
  if (!res.ok) throw new Error(`TheFork API ${res.status} on ${path}`);
  return res.json();
}

export async function syncTheFork(
  tenantId: string,
): Promise<{ written: number; embedded: number }> {
  const creds = await loadCredentials(tenantId, 'thefork');
  if (!creds?.apiKey || !creds?.restaurantId) {
    throw new Error('TheFork credentials not found for tenant');
  }

  try {
    // Probe: list recent reservations (endpoint shape depends on partner tier)
    const data = await forkGet(
      `/restaurants/${encodeURIComponent(creds.restaurantId)}/reservations?limit=25`,
      creds.apiKey,
    );
    const count = Array.isArray(data) ? data.length : (data?.data?.length ?? 0);
    console.log(`[thefork] tenant=${tenantId} probe: reservations=${count}`);
  } catch (e: any) {
    console.warn(`[thefork] tenant=${tenantId} probe failed: ${e?.message || e}`);
  }

  // TODO WP-thefork-ingest
  return { written: 0, embedded: 0 };
}
