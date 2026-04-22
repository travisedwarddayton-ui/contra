/**
 * EmailAccount helpers.
 *
 * An EmailAccount represents ONE inbox attached to a tenant. A tenant can
 * have many (e.g. bakery@ + orders@ + personal@). The reauth flag lives
 * here — per-inbox, not per-integration — because some accounts can be
 * healthy while others have revoked tokens.
 *
 * Disconnect policy: we keep the EmailAccount row (for historical context)
 * and flip isConnected=false; tokens are deleted; the system registry entry
 * is removed so the address frees up for re-adding elsewhere later.
 */

import {
  emailAccountsCol,
  oauthTokensCol,
  emailAccountRegistryCol,
} from './db/mongo.js';
import type { EmailAccount } from './types.js';

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listAccountsByTenant(tenantId: string): Promise<EmailAccount[]> {
  const col = await emailAccountsCol(tenantId);
  return col.find({}, { projection: { _id: 0 } }).sort({ connectedAt: 1 }).toArray() as Promise<EmailAccount[]>;
}

export async function getAccountById(
  tenantId: string,
  accountId: string,
): Promise<EmailAccount | null> {
  const col = await emailAccountsCol(tenantId);
  return col.findOne({ accountId }, { projection: { _id: 0 } });
}

export async function getAccountByAddress(
  tenantId: string,
  address: string,
): Promise<EmailAccount | null> {
  const col = await emailAccountsCol(tenantId);
  return col.findOne({ address: address.toLowerCase() }, { projection: { _id: 0 } });
}

/**
 * Cross-tenant lookup: does this address already belong to any tenant?
 * Used to enforce 409 on add-inbox.
 */
export async function findAddressOwner(
  address: string,
): Promise<{ tenantId: string; accountId: string } | null> {
  const registry = await emailAccountRegistryCol();
  const entry = await registry.findOne(
    { address: address.toLowerCase() },
    { projection: { _id: 0, tenantId: 1, accountId: 1 } },
  );
  return entry ? { tenantId: entry.tenantId, accountId: entry.accountId } : null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Register (or refresh) an address → tenant mapping in the system registry.
 * Safe to call on every connect/reconnect.
 */
export async function registerAddress(
  address: string,
  tenantId: string,
  accountId: string,
  provider: 'gmail' | 'outlook',
): Promise<void> {
  const registry = await emailAccountRegistryCol();
  const addr = address.toLowerCase();
  await registry.updateOne(
    { address: addr },
    {
      $set: { address: addr, tenantId, accountId, provider },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );
}

/** Remove the address from the global registry (on disconnect). */
export async function unregisterAddress(address: string): Promise<void> {
  const registry = await emailAccountRegistryCol();
  await registry.deleteOne({ address: address.toLowerCase() });
}

export async function markAccountNeedsReauth(
  tenantId: string,
  accountId: string,
  reason: string,
): Promise<void> {
  const col = await emailAccountsCol(tenantId);
  await col.updateOne(
    { accountId },
    { $set: { needsReauth: true, reauthReason: reason } },
  );
}

export async function clearAccountNeedsReauth(
  tenantId: string,
  accountId: string,
): Promise<void> {
  const col = await emailAccountsCol(tenantId);
  await col.updateOne(
    { accountId },
    { $unset: { needsReauth: '', reauthReason: '' } },
  );
}

export async function updateAccountLastSync(
  tenantId: string,
  accountId: string,
  at: Date = new Date(),
): Promise<void> {
  const col = await emailAccountsCol(tenantId);
  await col.updateOne({ accountId }, { $set: { lastSyncAt: at } });
}

/**
 * Flip the account to disconnected, delete its OAuth token, free the address
 * in the global registry. Emails remain in MongoDB + graph by design.
 */
export async function disconnectAccount(
  tenantId: string,
  accountId: string,
): Promise<{ address: string | null }> {
  const accountsCol = await emailAccountsCol(tenantId);
  const account = await accountsCol.findOne({ accountId }, { projection: { _id: 0, address: 1 } });

  await accountsCol.updateOne(
    { accountId },
    { $set: { isConnected: false }, $unset: { needsReauth: '', reauthReason: '' } },
  );

  const tokensCol = await oauthTokensCol(tenantId);
  await tokensCol.deleteOne({ accountId });

  if (account?.address) {
    await unregisterAddress(account.address);
  }

  return { address: account?.address ?? null };
}

/**
 * Count emails per account for display in the UI. Cheap aggregate.
 */
export async function emailCountsByAccount(
  tenantId: string,
): Promise<Record<string, number>> {
  const { emailsCol } = await import('./db/mongo.js');
  const col = await emailsCol(tenantId);
  const rows = await col.aggregate<{ _id: string; count: number }>([
    { $group: { _id: '$accountId', count: { $sum: 1 } } },
  ]).toArray();
  const out: Record<string, number> = {};
  for (const r of rows) out[r._id] = r.count;
  return out;
}
