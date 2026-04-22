/**
 * Stripe connector — payments
 *
 * Pulls charges, customers, subscriptions, and payouts using a restricted
 * API key. Canonical mapping (WP-follow-up):
 *   Stripe Charge       → CanonicalPayment
 *   Stripe Customer     → CanonicalCustomer
 *   Stripe Subscription → (extend canonical: Subscription entity)
 */

import { loadCredentials } from '../../../core/integration-credentials.js';

const STRIPE_BASE = 'https://api.stripe.com/v1';

async function stripeGet(path: string, apiKey: string): Promise<any> {
  const res = await fetch(`${STRIPE_BASE}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (res.status === 401) throw new Error('Stripe: unauthorized (check restricted key)');
  if (res.status === 403) throw new Error('Stripe: key lacks required scope');
  if (!res.ok) throw new Error(`Stripe API ${res.status} on ${path}`);
  return res.json();
}

export async function syncStripe(
  tenantId: string,
): Promise<{ written: number; embedded: number }> {
  const creds = await loadCredentials(tenantId, 'stripe');
  if (!creds?.apiKey) throw new Error('Stripe credentials not found for tenant');

  const [charges, customers] = await Promise.all([
    stripeGet('/charges?limit=25', creds.apiKey).catch(() => ({ data: [] })),
    stripeGet('/customers?limit=25', creds.apiKey).catch(() => ({ data: [] })),
  ]);

  console.log(
    `[stripe] tenant=${tenantId} probe: charges=${charges?.data?.length ?? 0} ` +
    `customers=${customers?.data?.length ?? 0}`,
  );

  // TODO WP-stripe-ingest
  return { written: 0, embedded: 0 };
}
