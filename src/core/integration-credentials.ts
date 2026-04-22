/**
 * Integration credential storage.
 *
 * Non-OAuth integrations (Holded, Stripe, TheFork, Toast, R365, …) store
 * API keys / passwords in the tenant's `integration_credentials` collection.
 * Values are AES-256-GCM encrypted at rest — the same encryption envelope
 * used for OAuth tokens.
 *
 * Rationale for a separate collection from `connected_integrations`:
 *   - Credentials should never appear in the marketplace view API response.
 *   - `connected_integrations.config` has historically been returned raw and
 *     may be in the hands of callers that expect it to be safe to surface.
 */

import { encryptToken, decryptToken, getTenantDb } from './db/mongo.js';

const COLLECTION = 'integration_credentials';

interface CredRecord {
  integrationId: string;
  fields:        Record<string, string>;  // each value is AES-encrypted
  updatedAt:     Date;
}

async function col(tenantId: string) {
  const db = await getTenantDb(tenantId);
  return db.collection<CredRecord>(COLLECTION);
}

/** Upsert a full credential record (encrypts every value). */
export async function saveCredentials(
  tenantId:      string,
  integrationId: string,
  creds:         Record<string, string>,
): Promise<void> {
  const encrypted: Record<string, string> = {};
  for (const [k, v] of Object.entries(creds)) {
    encrypted[k] = encryptToken(v);
  }
  const c = await col(tenantId);
  await c.updateOne(
    { integrationId },
    { $set: { integrationId, fields: encrypted, updatedAt: new Date() } },
    { upsert: true },
  );
}

/** Load + decrypt credentials for a single integration. */
export async function loadCredentials(
  tenantId:      string,
  integrationId: string,
): Promise<Record<string, string> | null> {
  const c = await col(tenantId);
  const doc = await c.findOne({ integrationId });
  if (!doc) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = decryptToken(v);
  }
  return out;
}

/** Remove the credentials for a single integration (on disconnect). */
export async function deleteCredentials(
  tenantId:      string,
  integrationId: string,
): Promise<void> {
  const c = await col(tenantId);
  await c.deleteOne({ integrationId });
}
