/**
 * Cross-source canonical types — shared shapes used by multiple persisters.
 *
 * Source-specific shapes live in their own modules:
 *   - email.ts          — CanonicalEmail (gmail / outlook)
 *   - finance.ts        — CanonicalTransaction (holded / r365 / quickbooks / xero)
 *   - payments.ts       — CanonicalPayment (stripe)
 *   - pos.ts            — CanonicalOrder, CanonicalOrderItem, CanonicalLocation (toast / square / clover)
 *   - crm.ts            — CRM types
 *
 * This module owns ONLY the cross-cutting `CanonicalParty` — the unified
 * counterparty entity (customers, suppliers, vendors, email senders) that
 * persisters across sources can derive from per-source data.
 */

/**
 * A counterparty — the "who" of a transaction or email.
 * Modelled separately from emails (which are also called Contact in the
 * schema for historical reasons; that one's keyed by email address).
 *
 * partyId convention: `<source>:<provider_party_id>` (e.g. 'stripe:cus_abc',
 * 'holded:contact_123', 'gmail:user@example.com').
 */
export interface CanonicalParty {
  partyId:    string;
  name:       string;
  email:      string | null;
  kind:       'customer' | 'supplier' | 'vendor' | 'employee' | 'other';
  source:     string;
  /** Most recent date we saw this party in a transaction or email. */
  lastSeenAt: Date;
  raw:        Record<string, unknown>;
}
