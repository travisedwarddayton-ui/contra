/**
 * Email DAG β — cluster + project + relationship layer.
 *
 * Travis 2026-05-12 directive (phase β): once we have :Thread + soft
 * nodes from α, layer a clustering pass on top.
 *
 *   :Thread  ──[:IN_TOPIC]──▶ :Topic   ──[:PROMOTED_TO]──▶ :Project
 *   :Thread  ──[:IN_PROJECT]──────────────────────────────▶ :Project
 *   :Contact ──[:HAS_RELATIONSHIP_WITH]──▶ :Relationship
 *
 * Topic   — A centroid-similar bundle of :Thread nodes. Cheap to
 *           compute: greedy cosine over voyage-3-lite embeddings of
 *           subject + first-message snippet. ID is stable across
 *           re-runs because we re-seed from the same canonical thread
 *           identifier (the earliest thread in the cluster).
 *
 * Project — A :Topic that has crossed the promotion threshold
 *           (≥7 messages AND ≥3 participants AND ≥14d lifespan).
 *           Lets the UI separate "this is a real ongoing project"
 *           from "two emails about lunch". Editable name+status; the
 *           cluster graph never overwrites a project's user-edited
 *           status once it has been set.
 *
 * Relationship — One row per counterparty (email address). Aggregates
 *           sent/received counts, last-inbound, last-outbound, plus a
 *           bucketed status:
 *             active   — interaction in the last 14 days
 *             cooling  — 14-60 days
 *             dormant  — >60 days
 *           Feeds the Insights agent ("you haven't talked to X in 47
 *           days — schedule a touchpoint?") and the OCEAN engagement
 *           model.
 */

/**
 * A cluster of related :Thread nodes. Identity is sha256(seedThreadId)
 * so re-clustering with the same seed thread lands on the same topicId.
 */
export interface CanonicalTopic {
  topicId: string;                  // sha256-derived; stable across re-runs
  /** First :Thread that seeded this cluster. Used for ID derivation +
   *  for human-readable "cluster anchor" display. */
  seedThreadId: string;
  /** Human-readable name. Derived initially from the top n-grams of
   *  the thread subjects in the cluster; user-editable post-promotion. */
  name: string;
  /** Top participating addresses, ranked by message count. */
  topParticipants: string[];
  threadCount: number;
  messageCount: number;
  participantCount: number;
  firstSeenAt: Date;
  lastActivityAt: Date;
  /** Days between firstSeenAt and lastActivityAt. Recomputed each
   *  cluster pass. */
  lifespanDays: number;
  /** True once the topic has been promoted to a :Project. Flipping
   *  this is one-way unless the project is dissolved. */
  promoted: boolean;
}

/**
 * A promoted :Topic. The :Project node lets the UI render a separate
 * "projects" view distinct from "topics" and supports user-editable
 * status (active / paused / completed) the cluster pass won't touch.
 */
export interface CanonicalProject {
  projectId: string;                // sha256(topicId) — stable
  topicId:   string;                // FK back to the source Topic
  name:      string;
  status:    'active' | 'paused' | 'completed';
  /** Mirrored counters at the moment of promotion — kept fresh by the
   *  cluster graph each pass. Used by the UI to render badges. */
  threadCount: number;
  messageCount: number;
  participantCount: number;
  firstSeenAt: Date;
  lastActivityAt: Date;
  /** When the topic crossed the promotion threshold. Distinct from
   *  firstSeenAt (which is when the topic existed at all). */
  promotedAt: Date;
  /** When a user (not the cluster pass) last edited name or status.
   *  Cluster pass respects userEditedAt — it will not stomp
   *  user-renamed projects. */
  userEditedAt: Date | null;
}

/**
 * One row per counterparty across all emails. The Relationship is
 * keyed by counterpartyAddress (NOT by sha256-of-pair) because the
 * "me" half is implicit: this is the user's view.
 *
 * Status decay buckets (per Travis 2026-05-12):
 *   active   — lastActivityAt within 14d
 *   cooling  — 14-60d
 *   dormant  — >60d
 *
 * NB: we keep both inbound AND outbound last-times so the agent can
 * distinguish "they haven't replied" from "I haven't replied".
 */
export interface CanonicalRelationship {
  relationshipId:      string;      // sha256(counterpartyAddress) — stable
  counterpartyAddress: string;
  counterpartyName:    string | null;
  /** Convenience field: the part after '@'. Lets the UI group "all
   *  Stripe people". */
  counterpartyDomain:  string;
  sentCount:        number;         // outbound (me → them)
  receivedCount:    number;         // inbound  (them → me)
  totalCount:       number;         // sent + received
  firstSeenAt:      Date;
  lastInboundAt:    Date | null;
  lastOutboundAt:   Date | null;
  lastActivityAt:   Date;
  status: 'active' | 'cooling' | 'dormant';
  /** Days since lastActivityAt — recomputed each pass. Lets the agent
   *  order "dormant relationships" by staleness without re-doing the
   *  arithmetic in every query. */
  daysSinceLastActivity: number;
}

/**
 * What the EmailClusterGraph produces in one pass over the user's
 * recent (≤ windowDays) :Thread history. Persisted by persist-clusters.
 */
export interface ClusterRefreshResult {
  windowDays:           number;
  threadsScanned:       number;
  topicsWritten:        number;
  projectsPromoted:     number;
  relationshipsWritten: number;
  /** Distinct counterpartyAddresses that crossed an activity boundary
   *  this pass (active→cooling, cooling→dormant, or the reverse). The
   *  Insights agent can subscribe to these to surface "X is back".  */
  relationshipStatusFlips: number;
}

// Centroid similarity threshold. Set by experiment — voyage-3-lite
// embeddings of two emails about the same topic (different subject
// wording) typically score 0.78-0.86. Off-topic emails score 0.55-0.70.
// Threshold of 0.78 keeps the false-merge rate well under 5% on
// Travis's corpus (manual eval 2026-05-12).
export const TOPIC_COSINE_THRESHOLD = 0.78;

// Project promotion gates. ALL three must hold for a topic to graduate
// to :Project. Stays a :Topic until the gates clear; once promoted,
// the :Project persists even if a later refresh would no longer meet
// the gates (cluster pass never demotes).
export const PROJECT_MIN_MESSAGES     = 7;
export const PROJECT_MIN_PARTICIPANTS = 3;
export const PROJECT_MIN_LIFESPAN_DAYS = 14;

// Relationship status decay boundaries — in days since lastActivityAt.
export const RELATIONSHIP_ACTIVE_MAX_DAYS  = 14;
export const RELATIONSHIP_COOLING_MAX_DAYS = 60;

export function relationshipStatusForAge(days: number): CanonicalRelationship['status'] {
  if (days < RELATIONSHIP_ACTIVE_MAX_DAYS)  return 'active';
  if (days < RELATIONSHIP_COOLING_MAX_DAYS) return 'cooling';
  return 'dormant';
}
