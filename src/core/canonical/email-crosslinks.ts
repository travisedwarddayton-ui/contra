/**
 * Email DAG γ — cross-graph link layer.
 *
 * Travis 2026-05-12 directive (phase γ): connect :Email nodes across
 * domains so a single Cypher walk can answer "show me the email that
 * confirms this calendar event" or "which thread was about invoice
 * F2026-1234".
 *
 *   (:Email)-[:REFERENCES_EVENT       { matchSource, score }]->(:CalendarEvent)
 *   (:Email)-[:REFERENCES_TRANSACTION { reference, amountConfirmed,
 *                                       partyConfirmed }]->(:Transaction)
 *
 * Linking strategy:
 *   Event linking — invite-strict + vector fallback
 *     • "invite":  sender ∈ Google's invite-mail addresses OR subject
 *       begins with "Invitation:" / "Updated invitation:" / "Cancelled:".
 *       Resolve by subject + receivedAt-vs-event-start window (±14d).
 *     • "vector":  embed email representative-text + event (summary +
 *       description) via voyage-3-lite; cosine ≥ 0.80 → link.
 *
 *   Transaction linking — three-signal anchor
 *     • Extract invoice-number candidates from email body (FAC-####,
 *       INV-####, F-2026-1234, A-####).
 *     • Cross-check transaction.amount appears verbatim in body.
 *     • Cross-check sender domain matches party email / party name.
 *     • Need ≥ 2 of 3 confirmations to link.
 *
 * Edges carry metadata so the UI can render *why* a link exists
 * (matchSource + score) and the auditor can re-derive it.
 *
 * Idempotent: edges are MERGEd by composite key. The Mongo
 * `email_links` collection mirrors edges 1:1 so query tools can list
 * "everything linked to this event" without writing Cypher.
 */

export type CrossLinkTargetKind = 'CalendarEvent' | 'Transaction';

export type EventMatchSource = 'invite' | 'vector';

/**
 * A persisted edge from an :Email to a :CalendarEvent. One per
 * (messageId, targetId) — duplicate detections collapse on MERGE.
 */
export interface CanonicalEmailEventLink {
  messageId:       string;        // :Email primary key
  sourceThreadId:  string | null;
  targetKind:      'CalendarEvent';
  targetId:        string;        // :CalendarEvent.eventId
  matchSource:     EventMatchSource;
  /** Cosine score for matchSource='vector'; null for matchSource='invite'. */
  score:           number | null;
  /** Verbatim shared signal: for "invite" links, the event subject; for
   *  "vector" the snippet of email subject that matched best. Lets the
   *  UI show "matched on: 'Q4 contract review meeting'". */
  evidence:        string;
  createdAt:       Date;
}

/**
 * A persisted edge from an :Email to a :Transaction. Carries the
 * three confirmation flags so the UI can show why we believe the link.
 */
export interface CanonicalEmailTransactionLink {
  messageId:        string;
  sourceThreadId:   string | null;
  targetKind:       'Transaction';
  targetId:         string;        // :Transaction.transactionId
  /** The invoice-number reference matched in the email body. Stored
   *  literally so re-runs can prove the link. */
  reference:        string;
  /** Amount cross-check: true when the email body contains a string
   *  representation of transaction.amount. */
  amountConfirmed:  boolean;
  /** Party cross-check: true when the email's sender domain matches
   *  the transaction's party name or email. */
  partyConfirmed:   boolean;
  /** Sum of confirmations (1..3). Caller uses ≥ 2 to gate link. */
  confidence:       number;
  createdAt:        Date;
}

export type CanonicalCrossLink =
  | CanonicalEmailEventLink
  | CanonicalEmailTransactionLink;

// ── Tunable thresholds (all named so contract tests can pin them) ──────────

/** Cosine threshold for vector-fallback Email↔Event linking. Lower
 *  than the topic threshold (0.78) because event description+summary
 *  is much longer than a typical email's representative text — even
 *  on-topic pairs score in the 0.70-0.82 band. 0.80 is the 95th-pctile
 *  false-merge boundary in a 50-pair manual eval (Travis 2026-05-12). */
export const EVENT_VECTOR_THRESHOLD = 0.80;

/** Confirmation floor for transaction linking — must be ≥ 2 of 3
 *  signals (reference, amount, party). Reference alone is too noisy
 *  (some vendors reuse "INV-001"); two anchors keep false-links
 *  effectively zero. */
export const TRANSACTION_LINK_MIN_CONFIDENCE = 2;

/** ± days around the event start that an invite email's receivedAt
 *  may sit and still be matched. Covers reminder + reschedule emails
 *  that arrive days before or after the actual event. */
export const EVENT_INVITE_WINDOW_DAYS = 14;

/** ± days around an email's receivedAt that a candidate event's start
 *  may sit for vector-fallback linking. Keeps the candidate set
 *  small. */
export const EVENT_VECTOR_WINDOW_DAYS = 30;

/** Senders that strongly imply an invite-type email. Match is
 *  case-insensitive, suffix-style. */
export const INVITE_SENDER_PATTERNS = [
  'calendar-notification@google.com',
  '@calendar.google.com',
  'noreply@calendar.google.com',
];

/** Subject prefixes that strongly imply an invite email. */
export const INVITE_SUBJECT_PATTERNS: RegExp[] = [
  /^invitation:\s/i,
  /^updated invitation:\s/i,
  /^cancell?ed event:\s/i,
  /^declined:\s/i,
  /^accepted:\s/i,
];
