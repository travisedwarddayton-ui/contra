/**
 * gmail-agent local re-export of the canonical Email type.
 * Source-of-truth lives in core/canonical/email.ts (rich shape with
 * CC/BCC, bodyHtml, attachmentCount, importance, etc.).
 */
export type { CanonicalEmail } from '../../core/canonical/email.js';
