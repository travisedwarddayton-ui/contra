/**
 * Google Drive connector
 *
 * Uses the tenant's primary Google OAuth token with `drive.readonly` scope,
 * granted via the `add-google-service` flow.
 *
 * Canonical mapping (WP-follow-up): CanonicalDocument (new entity) with
 * embeddable text extracted from docs/sheets/slides as a second pass.
 */

import { getValidAccessToken } from '../../../core/oauth-refresh.js';
import { listAccountsByTenant } from '../../../core/email-accounts.js';

const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';

async function driveGet(path: string, accessToken: string): Promise<any> {
  const res = await fetch(`${DRIVE_BASE}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) throw new Error('Google Drive: token expired or missing scope');
  if (!res.ok) throw new Error(`Google Drive ${res.status} on ${path}`);
  return res.json();
}

async function firstGmailAccountId(tenantId: string): Promise<string | null> {
  const accounts = (await listAccountsByTenant(tenantId))
    .filter(a => a.provider === 'gmail' && a.isConnected);
  return accounts[0]?.accountId ?? null;
}

export async function syncGoogleDrive(
  tenantId: string,
): Promise<{ written: number; embedded: number }> {
  const accountId = await firstGmailAccountId(tenantId);
  if (!accountId) throw new Error('Google Drive requires a connected Gmail account for auth');

  const token = await getValidAccessToken(tenantId, accountId);

  // Probe: list 25 most recently modified files
  const files = await driveGet(
    '/files?pageSize=25&orderBy=modifiedTime desc&fields=files(id,name,mimeType,modifiedTime,owners,size)',
    token,
  ).catch(() => ({ files: [] }));

  console.log(`[google_drive] tenant=${tenantId} probe: files=${files?.files?.length ?? 0}`);

  // TODO WP-gdrive-ingest
  return { written: 0, embedded: 0 };
}
