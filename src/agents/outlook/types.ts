/**
 * outlook-agent local re-export of the canonical Email type.
 * Source-of-truth lives in core/canonical/email.ts (CanonicalEmail.source
 * union already includes 'outlook').
 */
export type { CanonicalEmail } from '../../core/canonical/email.js';
