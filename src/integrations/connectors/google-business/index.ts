/**
 * Google Business Profile connector
 *
 * Reads the tenant's owned business locations, recent reviews, and profile
 * insights. Uses the tenant's primary Google OAuth token with the
 * `business.manage` scope, granted via the `add-google-service` flow.
 *
 * NB: The Business Profile Performance / My Business Account Management APIs
 * require one-time provider approval via the Business Profile API form.
 * Once approved, this connector works against the authenticated account
 * without further per-tenant review.
 *
 * Canonical mapping (WP-follow-up):
 *   Location → CanonicalPlace
 *   Review   → CanonicalReview (new entity — senti-embeddable)
 */

import { getValidAccessToken } from '../../../core/oauth-refresh.js';
import { listAccountsByTenant } from '../../../core/email-accounts.js';

const ACCOUNTS_BASE = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const BUSINESS_INFO_BASE = 'https://mybusinessbusinessinformation.googleapis.com/v1';

async function gbpGet(url: string, accessToken: string): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (res.status === 401) throw new Error('Google Business Profile: token expired or missing scope');
  if (res.status === 403) throw new Error('Google Business Profile: provider approval not yet granted for this app');
  if (!res.ok) throw new Error(`Google Business Profile ${res.status} on ${url}`);
  return res.json();
}

async function firstGmailAccountId(tenantId: string): Promise<string | null> {
  const accounts = (await listAccountsByTenant(tenantId))
    .filter(a => a.provider === 'gmail' && a.isConnected);
  return accounts[0]?.accountId ?? null;
}

export async function syncGoogleBusiness(
  tenantId: string,
): Promise<{ written: number; embedded: number }> {
  const accountId = await firstGmailAccountId(tenantId);
  if (!accountId) throw new Error('Google Business Profile requires a connected Gmail account for auth');

  const token = await getValidAccessToken(tenantId, accountId);

  try {
    const accounts = await gbpGet(`${ACCOUNTS_BASE}/accounts`, token);
    const accountRef = accounts?.accounts?.[0]?.name;
    let locationCount = 0;
    if (accountRef) {
      const locations = await gbpGet(
        `${BUSINESS_INFO_BASE}/${accountRef}/locations?readMask=name,title,storefrontAddress`,
        token,
      );
      locationCount = locations?.locations?.length ?? 0;
    }
    console.log(`[google_business] tenant=${tenantId} probe: accounts=${accounts?.accounts?.length ?? 0} locations=${locationCount}`);
  } catch (e: any) {
    console.warn(`[google_business] tenant=${tenantId} probe failed: ${e?.message || e}`);
  }

  // TODO WP-gbp-ingest
  return { written: 0, embedded: 0 };
}
