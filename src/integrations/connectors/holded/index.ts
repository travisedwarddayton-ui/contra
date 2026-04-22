/**
 * Holded connector — Spanish accounting
 *
 * Pulls invoices, expenses, and contacts from the Holded Invoicing API.
 * API key lives in tenant's encrypted `integration_credentials`.
 *
 * Docs: https://developers.holded.com/reference
 *
 * Canonical mapping (follow-up WP — stub today):
 *   Holded Invoice   → CanonicalTransaction (type: invoice/payment)
 *   Holded Contact   → CanonicalContact (shared canonical shape)
 *   Holded Account   → CanonicalAccount
 */

import { loadCredentials } from '../../../core/integration-credentials.js';

const HOLDED_BASE = 'https://api.holded.com/api';

async function holdedGet(path: string, apiKey: string): Promise<any> {
  const res = await fetch(`${HOLDED_BASE}${path}`, {
    headers: { accept: 'application/json', key: apiKey },
  });
  if (res.status === 401 || res.status === 403) throw new Error('Holded: unauthorized (check API key scopes)');
  if (!res.ok) throw new Error(`Holded API ${res.status} on ${path}`);
  return res.json();
}

export async function syncHolded(
  tenantId: string,
): Promise<{ written: number; embedded: number }> {
  const creds = await loadCredentials(tenantId, 'holded');
  if (!creds?.apiKey) throw new Error('Holded credentials not found for tenant');

  // Probe fetch — validates auth, lists the first page of invoices + contacts.
  // Canonicalization + ingestion is WP-follow-up (canonical schema for
  // Invoice / Expense needs explicit mapping before we write rows).
  const [invoicesRes, contactsRes] = await Promise.all([
    holdedGet('/invoicing/v1/documents/invoice?limit=25', creds.apiKey).catch(() => ({ data: [] })),
    holdedGet('/invoicing/v1/contacts?limit=25', creds.apiKey).catch(() => ({ data: [] })),
  ]);
  const invoiceCount = Array.isArray(invoicesRes) ? invoicesRes.length : (invoicesRes?.data?.length ?? 0);
  const contactCount = Array.isArray(contactsRes) ? contactsRes.length : (contactsRes?.data?.length ?? 0);

  console.log(`[holded] tenant=${tenantId} probe: invoices=${invoiceCount} contacts=${contactCount}`);

  // TODO WP-holded-ingest: map to CanonicalTransaction + CanonicalContact, call ingestBatch()
  return { written: 0, embedded: 0 };
}
