/**
 * Email DAG α — soft-node intent layer.
 *
 * Per Travis 2026-05-12: "plan the world class DAG for email". This
 * file declares the soft-node shapes that the EmailDAGGraph extracts
 * from each email thread via Claude. These nodes live in MongoDB for
 * durability + replay AND in FalkorDB as graph nodes the agent can
 * Cypher-walk.
 *
 * Each soft node carries provenance back to its source :Email via
 * sourceMessageId + sourceThreadId so the user can always click
 * through to the original.
 *
 * Closure semantics (very important for "who's waiting on me"):
 *   - A :Commitment is OPEN until a later message in the same thread
 *     fulfils it (the extractor reports closesCommitmentIds).
 *   - A :Question is OPEN until a later message answers it.
 *   - An :ActionItem is OPEN until the user marks it DONE or the
 *     extractor sees a "done"/"shipped"/"sent" signal in a later
 *     message.
 */

/**
 * A promise made in or received via email. The most leverage-y soft
 * node — feeds the Calendar agent's "Action:" blocks AND the Insights
 * agent's conscientiousness signal (met-vs-missed ratio).
 */
export interface CanonicalCommitment {
  commitmentId: string;             // ULID; stable across re-extraction
  /** The verbatim sentence from the email that we treat as the commitment.
   *  Required for trust — the agent can prove it didn't hallucinate. */
  quotedSentence: string;
  /** A normalised summary of what was promised, written by the extractor.
   *  Lower-noise than the raw quote — "Send Q4 contract" not "I'll get
   *  the Q4 contract over to you Friday morning latest." */
  text: string;
  direction: 'outbound' | 'inbound'; // I promised them / they promised me
  /** Counterparty's email address. For outbound: the recipient who
   *  expects fulfilment. For inbound: the sender who promised. */
  counterpartyAddress: string;
  /** Extracted due-by, when stated in the source. Many commitments
   *  don't have an explicit date — those leave dueAt null and surface
   *  only when "still open after N days" heuristics trip. */
  dueAt: Date | null;
  status: 'open' | 'met' | 'missed' | 'voided';
  /** When the extractor first saw this commitment. Stable across
   *  re-runs even if status changes. */
  createdAt: Date;
  /** Set when status transitions to met/missed/voided. */
  closedAt: Date | null;
  /** Provenance — every soft node points back to its source email so
   *  the UI can render "click to see the original message". */
  sourceMessageId: string;
  sourceThreadId:  string;
  /** Set on transition to 'met' — the messageId of the email that
   *  fulfilled the commitment. Lets the UI render "fulfilled by [link
   *  to email]". */
  fulfilledByMessageId: string | null;
}

/**
 * A question asked in an email that may or may not have been answered.
 * Open questions are the spine of "who's waiting on me".
 */
export interface CanonicalQuestion {
  questionId: string;
  quotedSentence: string;
  text: string;                     // normalised summary
  askedByAddress: string;           // sender who posed the question
  askedAt: Date;
  status: 'open' | 'answered' | 'voided';
  createdAt: Date;
  closedAt: Date | null;
  sourceMessageId: string;
  sourceThreadId:  string;
  answeredByMessageId: string | null;
}

/**
 * A task extracted from an email — usually but not always promised by
 * the user. These get promoted to Calendar :Event nodes (via the
 * Calendar agent's create_calendar_event tool) once they're given a
 * time slot.
 *
 * ActionItem is distinct from Commitment: a commitment is a STATED
 * promise ("I'll send X by Friday"); an action item is an INFERRED
 * task ("the email asks for X but you haven't replied — you should").
 * Some actions ARE commitments and vice-versa; in those cases both
 * nodes get created and a [:DERIVED_FROM] edge links them.
 */
export interface CanonicalActionItem {
  actionId: string;
  text: string;
  /** True if the action is the user's responsibility; false if it's
   *  on a counterparty (e.g., "supplier should send invoice next week"
   *  becomes an ActionItem with ownedByMe=false). */
  ownedByMe: boolean;
  dueAt: Date | null;
  status: 'open' | 'done' | 'dropped';
  createdAt: Date;
  closedAt: Date | null;
  sourceMessageId: string;
  sourceThreadId:  string;
  /** Set when the action lands on the calendar — the eventId of the
   *  created Google Calendar event. Lets the UI render "scheduled
   *  for Mon 9am". */
  scheduledAsEventId: string | null;
}

/**
 * A thread record — lightweight pointer that groups :Email nodes.
 * Already used implicitly via Email.threadId; the explicit :Thread
 * node lets the graph cluster threads into :Topic and :Project in
 * phase β.
 */
export interface CanonicalThread {
  threadId: string;
  firstSeenAt: Date;
  lastActivityAt: Date;
  messageCount: number;
  participants: string[];           // de-duped email addresses
  /** Subject line of the latest message in the thread. Useful for
   *  display + as a topic-clustering signal. */
  subject: string;
  source: 'gmail' | 'outlook';
  /** Set by the topic-clustering phase (β). Null until then. */
  topicId: string | null;
}

/**
 * The structured output the LLM intent extractor returns for one
 * thread. The dag-graph passes a thread of emails in; this comes back.
 * Schema is enforced via tool-use on the Anthropic API.
 */
export interface ThreadIntentExtraction {
  commitments: Array<Omit<CanonicalCommitment, 'commitmentId' | 'createdAt' | 'closedAt' | 'fulfilledByMessageId' | 'status'> & {
    /** Soft suggestion from the extractor — final status is computed
     *  by the closure pass which also reads later messages in the
     *  thread. */
    suggestedStatus?: CanonicalCommitment['status'];
  }>;
  questions: Array<Omit<CanonicalQuestion, 'questionId' | 'createdAt' | 'closedAt' | 'answeredByMessageId' | 'status'> & {
    suggestedStatus?: CanonicalQuestion['status'];
  }>;
  actions: Array<Omit<CanonicalActionItem, 'actionId' | 'createdAt' | 'closedAt' | 'scheduledAsEventId' | 'status'>>;
  /** Closures the extractor detected by reading messages later in the
   *  thread. These are messageId references to prior commitments/
   *  questions that this email closes. */
  closures: {
    fulfilledCommitmentSourceMessageIds: string[];
    answeredQuestionSourceMessageIds:    string[];
  };
}
