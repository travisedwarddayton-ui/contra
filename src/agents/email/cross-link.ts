/**
 * Pure cross-link extractors + scorers for the email DAG γ layer.
 *
 * All exports here are pure functions — no I/O, no env access — so the
 * contract tests can hit every code path without fixtures. The
 * EmailCrossLinkGraph wires these into a LangGraph state machine and
 * adds the database I/O.
 *
 * The two domains we link to in γ:
 *
 *   Transactions — anchored by three signals
 *     1. invoice-number reference (regex extract → transactions.reference)
 *     2. amount cross-check (transaction.amount appears in body)
 *     3. party domain match (sender domain ≈ transaction.partyName/email)
 *   ≥ 2 of 3 → link.
 *
 *   CalendarEvents — invite-strict OR vector fallback
 *     • Invite: sender ∈ Google calendar-notification senders OR subject
 *       prefix matches one of INVITE_SUBJECT_PATTERNS. Resolve by
 *       subject-similarity + ±14-day event-start proximity.
 *     • Vector: voyage-3-lite cosine ≥ 0.80 over the email's
 *       representative text vs the event's (summary + description),
 *       constrained to ±30 days of the email's receivedAt.
 *
 * Travis 2026-05-12 phase γ.
 */

import {
  INVITE_SENDER_PATTERNS,
  INVITE_SUBJECT_PATTERNS,
  TRANSACTION_LINK_MIN_CONFIDENCE,
} from '../../core/canonical/email-crosslinks.js';

// ───────────────────────────────────────────────────────────────────────────
// Invoice-number extraction
// ───────────────────────────────────────────────────────────────────────────

/**
 * Patterns for invoice / reference numbers seen in Travis's corpus +
 * common Spanish/EU vendor formats.
 *
 *   F-2026-1234, F2026/0123       — Holded / Spanish A/R sequences
 *   FAC-####, FRA-####, FACT-#### — French/Spanish factura
 *   INV-####, INV/####            — English-language invoices
 *   A-####, B-####, C-####        — Single-letter prefix Spanish series
 *   #-RECIBO-####                 — Spanish receipt format
 *
 * The patterns are intentionally tight (must have a separator + 3+
 * digits) so they don't false-match arbitrary numbers in marketing
 * copy. The contract tests pin every one.
 */
const INVOICE_PATTERNS: RegExp[] = [
  /\bF[-/]?\d{4}[-/]\d{3,6}\b/gi,                 // F-2026-1234, F2026/0123
  // Holded / Spanish A/R live-corpus format: F260001 (6-8 digits, no
  // separator — F + YYMMSS or F + YYNNNN). Live-test 2026-05-12 found
  // 28 of 127 transactions match this shape; the separator-required
  // pattern above caught 0 of them.
  /\bF\d{6,8}\b/g,
  /\b(FAC|FRA|FACT|FACTURA)[-/.]?\d{3,8}\b/gi,    // FAC-1234, FACTURA1234
  /\b(INV|INVOICE)[-/.]?\d{3,10}\b/gi,            // INV-1234, INV/12345
  /\b[A-C][-/]\d{4,8}\b/gi,                       // A-1234, B/12345
  /\bRECIBO[-/]?\d{3,8}\b/gi,                     // RECIBO-1234
];

/**
 * Extract distinct invoice-number candidates from email body text.
 * Returns deduped, upper-cased references in stable insertion order.
 */
export function extractInvoiceCandidates(body: string): string[] {
  if (!body) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const re of INVOICE_PATTERNS) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
      const ref = m[0].toUpperCase();
      if (seen.has(ref)) continue;
      seen.add(ref);
      out.push(ref);
    }
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────────
// Amount extraction & comparison
// ───────────────────────────────────────────────────────────────────────────

/**
 * Pull monetary amounts from text. Tolerates EU (1.234,56 €) and US
 * (1,234.56 / $1234.56) notations. Returns an array of Numbers in
 * the order they appeared.
 *
 * Important: this is a "is this number mentioned anywhere" detector,
 * not an accounting parser. Decimals may be ambiguous (1.234 means
 * 1234 in EU vs 1.234 in US), so we generate BOTH interpretations and
 * the cross-checker accepts either.
 */
export function extractAmounts(body: string): number[] {
  if (!body) return [];
  // Matches: 1.234,56 / 1,234.56 / 1234 / 1234,56 / 1234.56 — with
  // optional € or $ on either side. Trailing/leading currency is
  // captured by the surrounding chars but not required for the
  // numeric extraction.
  const re = /(?<![A-Za-z0-9])(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})?|\d+[.,]\d{2})(?![A-Za-z0-9])/g;
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const raw = m[1];
    // EU interpretation: '.' = thousands, ',' = decimal.
    const eu = Number(raw.replace(/\./g, '').replace(',', '.'));
    // US interpretation: ',' = thousands, '.' = decimal.
    const us = Number(raw.replace(/,/g, ''));
    if (!Number.isNaN(eu)) out.push(eu);
    if (!Number.isNaN(us) && us !== eu) out.push(us);
  }
  return out;
}

/**
 * Does `body` mention `amount`? Tolerance is 1 cent to cover
 * rounding-display differences. Falls back to substring match for
 * formatted strings ("1.234,56") in case extractAmounts missed an
 * exotic format.
 */
export function bodyMentionsAmount(body: string, amount: number): boolean {
  if (!body || !Number.isFinite(amount)) return false;
  const tol = 0.01;
  for (const n of extractAmounts(body)) {
    if (Math.abs(n - amount) <= tol) return true;
  }
  // Last-resort substring check using both notations.
  const us = amount.toFixed(2);
  const eu = us.replace('.', ',');
  return body.includes(us) || body.includes(eu);
}

// ───────────────────────────────────────────────────────────────────────────
// Sender domain ↔ Party matching
// ───────────────────────────────────────────────────────────────────────────

/** Strip everything but ASCII letters + digits, lowercase. Used to
 *  compare "ACME, S.L." against "acme-supplies.com". */
function normaliseToken(s: string): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Heuristic match between an email sender's domain and a party's
 * name/email. Two signals: shared token of length ≥ 4 between the
 * domain root and the party name, or substring match.
 */
export function senderMatchesParty(args: {
  senderAddress:   string;
  partyName:       string | null;
  partyEmail?:     string | null;
}): boolean {
  const { senderAddress, partyName, partyEmail } = args;
  const domain = senderAddress.includes('@') ? senderAddress.split('@')[1] : '';
  if (!domain) return false;

  if (partyEmail && partyEmail.includes('@')) {
    if (partyEmail.split('@')[1].toLowerCase() === domain.toLowerCase()) return true;
  }
  if (!partyName) return false;

  const domainRoot = domain.split('.')[0];        // "stripe.com" → "stripe"
  const dn = normaliseToken(domainRoot);
  const pn = normaliseToken(partyName);
  if (!dn || !pn) return false;
  if (dn.length >= 4 && pn.includes(dn)) return true;
  if (pn.length >= 4 && dn.includes(pn)) return true;
  return false;
}

// ───────────────────────────────────────────────────────────────────────────
// Transaction-link scoring
// ───────────────────────────────────────────────────────────────────────────

export interface TransactionCandidate {
  transactionId: string;
  reference:     string;
  amount:        number;
  partyName:     string | null;
  partyEmail?:   string | null;
}

export interface TransactionLinkScore {
  transactionId:   string;
  reference:       string;
  amountConfirmed: boolean;
  partyConfirmed:  boolean;
  /** Sum of 1 (reference) + (amountConfirmed?1:0) + (partyConfirmed?1:0). */
  confidence:      number;
}

/**
 * Score a candidate transaction against an email. The reference match
 * is implicit (the caller already filtered transactions by extracted
 * invoice numbers); this fn computes the other two signals + the sum.
 */
export function scoreTransactionLink(args: {
  emailBody:     string;
  senderAddress: string;
  candidate:     TransactionCandidate;
}): TransactionLinkScore {
  const { emailBody, senderAddress, candidate } = args;
  const amountConfirmed = bodyMentionsAmount(emailBody, candidate.amount);
  const partyConfirmed  = senderMatchesParty({
    senderAddress,
    partyName:  candidate.partyName,
    partyEmail: candidate.partyEmail,
  });
  const confidence = 1 + (amountConfirmed ? 1 : 0) + (partyConfirmed ? 1 : 0);
  return {
    transactionId: candidate.transactionId,
    reference:     candidate.reference,
    amountConfirmed,
    partyConfirmed,
    confidence,
  };
}

/** True when score is at or above the linking floor. */
export function shouldLinkTransaction(score: TransactionLinkScore): boolean {
  return score.confidence >= TRANSACTION_LINK_MIN_CONFIDENCE;
}

// ───────────────────────────────────────────────────────────────────────────
// Invite-email detection + matching
// ───────────────────────────────────────────────────────────────────────────

export function isInviteEmail(args: {
  fromAddress: string;
  subject:     string;
}): boolean {
  // SUBJECT-FIRST detection. Live-test 2026-05-12 found the sender
  // alone over-triggers: Google's daily-agenda email comes from
  // calendar-notification@google.com with subject "You have no events
  // scheduled today" — not an invite. Require the subject prefix as
  // the necessary signal; sender list stays available for analytics
  // but no longer gates linking on its own.
  for (const re of INVITE_SUBJECT_PATTERNS) {
    if (re.test(args.subject ?? '')) return true;
  }
  return false;
}

/**
 * From an invite-email subject ("Invitation: Q4 contract review @
 * Mon Jun 1, 10am") strip the leading prefix and the trailing "@"
 * date marker that Google adds. Returns the cleaned event name.
 */
export function stripInvitePrefix(subject: string): string {
  let s = (subject ?? '').trim();
  for (const re of INVITE_SUBJECT_PATTERNS) {
    s = s.replace(re, '');
  }
  // Google appends "@ <date>" — keep only the part before it.
  const atIdx = s.lastIndexOf(' @ ');
  if (atIdx > 5) s = s.slice(0, atIdx);
  return s.trim();
}

/**
 * Loose subject↔event name comparison. Lowercased token overlap of
 * length ≥ 4 OR Levenshtein-ish substring match. Cheap.
 */
export function subjectMatchesEvent(emailSubject: string, eventSummary: string): boolean {
  const a = (emailSubject ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const b = (eventSummary ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!a || !b) return false;
  if (a === b)            return true;
  if (a.includes(b) && b.length >= 4) return true;
  if (b.includes(a) && a.length >= 4) return true;
  // Token overlap fallback.
  const ta = new Set(a.split(' ').filter(t => t.length >= 4));
  const tb = new Set(b.split(' ').filter(t => t.length >= 4));
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared >= 2;
}

// ───────────────────────────────────────────────────────────────────────────
// Vector-fallback cosine + representative text
// ───────────────────────────────────────────────────────────────────────────

/** Plain cosine similarity. Re-exported (rather than reaching into
 *  cluster-topics) so the γ tests don't drag the β module. */
export function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** Build the representative text for vector linking. Mirrors
 *  cluster-topics.buildRepresentativeText but stays domain-scoped. */
export function buildEmailLinkText(args: {
  subject:    string;
  bodyText:   string;
}): string {
  const subj = (args.subject ?? '').replace(/\s+/g, ' ').trim();
  const body = (args.bodyText ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return `Subject: ${subj}\n${body}`;
}

export function buildEventLinkText(args: {
  summary:    string;
  description?: string | null;
  location?:  string | null;
}): string {
  const head = (args.summary ?? '').replace(/\s+/g, ' ').trim();
  const desc = (args.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const loc  = (args.location    ?? '').replace(/\s+/g, ' ').trim();
  return `Event: ${head}\nLocation: ${loc}\n${desc}`;
}
