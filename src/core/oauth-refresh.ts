/**
 * OAuth token refresh — provider-agnostic entry point.
 *
 * Every outbound call to a third-party API should go through
 * `getValidAccessToken(tenantId, accountId)` rather than reading the
 * stored access token directly. This centralizes:
 *   - proactive refresh (before expiry) so we never burn an API call on a 401
 *   - Microsoft refresh-token rotation
 *   - marking the connected integration `needsReauth` on terminal failure
 *     so the UI can surface a Reconnect prompt
 */

import { oauthTokensCol, encryptToken, decryptToken } from './db/mongo.js';
import { markAccountNeedsReauth } from './email-accounts.js';

// Refresh when the token has < this many ms of life remaining.
const REFRESH_SKEW_MS = 60_000;

export class TokenRefreshFailed extends Error {
  constructor(public readonly provider: string, message: string) {
    super(`[${provider}] ${message}`);
    this.name = 'TokenRefreshFailed';
  }
}

/**
 * Return a valid (unexpired) access token for the given account,
 * refreshing transparently if needed.
 *
 * @param forceRefresh  skip the expiry check and always exchange the refresh token
 *                      (use from a 401 retry)
 */
export async function getValidAccessToken(
  tenantId: string,
  accountId: string,
  forceRefresh = false,
): Promise<string> {
  const col = await oauthTokensCol(tenantId);
  const doc = await col.findOne({ accountId });
  if (!doc) throw new TokenRefreshFailed('oauth', `No token found for accountId=${accountId}`);

  const expiresInMs = (doc.expiryDate ?? 0) - Date.now();
  if (!forceRefresh && expiresInMs > REFRESH_SKEW_MS) {
    return decryptToken(doc.accessToken as string);
  }

  if (!doc.refreshToken) {
    await markAccountNeedsReauth(tenantId, accountId, 'No refresh token on file');
    throw new TokenRefreshFailed(doc.provider, 'No refresh token stored — user must re-auth');
  }

  const refreshToken = decryptToken(doc.refreshToken as string);

  try {
    const refreshed =
      doc.provider === 'gmail'
        ? await refreshGoogle(refreshToken)
        : doc.provider === 'outlook'
          ? await refreshMicrosoft(refreshToken)
          : (() => { throw new TokenRefreshFailed(doc.provider, `Unknown provider: ${doc.provider}`); })();

    // Persist the new access token + (possibly rotated) refresh token
    const update: Record<string, any> = {
      accessToken: encryptToken(refreshed.access_token),
      expiryDate:  Date.now() + refreshed.expires_in * 1000,
      updatedAt:   new Date(),
    };
    if (refreshed.refresh_token) {
      update.refreshToken = encryptToken(refreshed.refresh_token);
    }
    await col.updateOne({ accountId }, { $set: update });

    return refreshed.access_token;
  } catch (err: any) {
    const reason = err?.message ?? 'Unknown refresh error';
    await markAccountNeedsReauth(tenantId, accountId, reason);
    throw new TokenRefreshFailed(doc.provider, reason);
  }
}

// ---------------------------------------------------------------------------
// Google — refresh tokens do NOT rotate. Same refresh_token keeps working
// until the user revokes consent or it goes unused for 6 months.
// ---------------------------------------------------------------------------

async function refreshGoogle(refreshToken: string): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('Google OAuth credentials not configured');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type:    'refresh_token',
    }).toString(),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google token refresh ${res.status}: ${body.slice(0, 300)}`);
  }

  return res.json();
}

// ---------------------------------------------------------------------------
// Microsoft — refresh tokens DO rotate. Each refresh returns a new
// refresh_token that must replace the old one, or the next refresh fails.
// ---------------------------------------------------------------------------

async function refreshMicrosoft(refreshToken: string): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}> {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const msTenantId = process.env.MICROSOFT_TENANT_ID || 'common';
  if (!clientId || !clientSecret) throw new Error('Microsoft OAuth credentials not configured');

  const res = await fetch(
    `https://login.microsoftonline.com/${msTenantId}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id:     clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type:    'refresh_token',
      }).toString(),
    },
  );

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Microsoft token refresh ${res.status}: ${body.slice(0, 300)}`);
  }

  return res.json();
}

