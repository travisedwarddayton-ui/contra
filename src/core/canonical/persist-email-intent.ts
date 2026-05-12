/**
 * Persist soft-node intent (commitments / questions / action items)
 * extracted by the EmailDAGGraph.
 *
 * Writes to BOTH stores:
 *   - Mongo: commitments / questions / action_items / threads collections
 *            (durability, structured queries, replay).
 *   - FalkorDB: :Commitment / :Question / :ActionItem / :Thread nodes
 *               with the full edge alphabet from the DAG plan:
 *
 *      (:Email)-[:MADE_COMMITMENT]->(:Commitment)
 *      (:Email)-[:ASKED_QUESTION]->(:Question)
 *      (:Email)-[:SPAWNED_ACTION]->(:ActionItem)
 *      (:Email)-[:IN_THREAD]->(:Thread)
 *      (:Email)-[:REPLY_TO]->(:Email)   (when In-Reply-To header is set;
 *                                        handled separately by persist-emails)
 *      (:Commitment)-[:FULFILLED_BY]->(:Email)
 *      (:Question)-[:ANSWERED_BY]->(:Email)
 *
 * Idempotent — re-running over the same thread updates rather than
 * duplicates. Commitment/question identity is (sourceMessageId +
 * quotedSentence-hash) so re-extraction doesn't create twins.
 */

import { createHash } from 'node:crypto';
import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type {
  CanonicalCommitment,
  CanonicalQuestion,
  CanonicalActionItem,
  CanonicalThread,
  ThreadIntentExtraction,
} from './email-intent.js';

export interface PersistIntentResult {
  threadsWritten:     number;
  commitmentsWritten: number;
  questionsWritten:   number;
  actionsWritten:     number;
  closuresApplied:    number;
}

/**
 * Stable id derivation: same source message + same quoted sentence
 * always produces the same commitmentId. Lets re-extraction be
 * idempotent without consulting Mongo first.
 */
function deriveCommitmentId(sourceMessageId: string, quotedSentence: string): string {
  return 'cmt_' + createHash('sha256').update(`${sourceMessageId}\0${quotedSentence}`).digest('hex').slice(0, 24);
}
function deriveQuestionId(sourceMessageId: string, quotedSentence: string): string {
  return 'q_' + createHash('sha256').update(`${sourceMessageId}\0${quotedSentence}`).digest('hex').slice(0, 24);
}
function deriveActionId(sourceMessageId: string, text: string): string {
  return 'act_' + createHash('sha256').update(`${sourceMessageId}\0${text}`).digest('hex').slice(0, 24);
}

export async function persistEmailIntent(opts: {
  tenantId: TenantId;
  thread:   CanonicalThread;
  intent:   ThreadIntentExtraction;
  /** Map sourceMessageId → received-at (for closure timestamps). */
  receivedAtByMessageId: Map<string, Date>;
}): Promise<PersistIntentResult> {
  const { tenantId, thread, intent, receivedAtByMessageId } = opts;
  const now = new Date();
  const db = await getTenantDb(tenantId);

  // ── 1. Thread row + node ───────────────────────────────────────────────
  await db.collection('threads').updateOne(
    { threadId: thread.threadId },
    {
      $set: {
        lastActivityAt: thread.lastActivityAt,
        messageCount:   thread.messageCount,
        participants:   thread.participants,
        subject:        thread.subject,
        source:         thread.source,
        topicId:        thread.topicId,
      },
      $setOnInsert: { threadId: thread.threadId, firstSeenAt: thread.firstSeenAt },
    },
    { upsert: true },
  );
  await graphWrite(
    tenantId,
    `MERGE (t:Thread { threadId: $threadId })
     SET t.lastActivityAt = $lastActivityAt,
         t.messageCount   = $messageCount,
         t.subject        = $subject,
         t.source         = $source`,
    {
      threadId:       thread.threadId,
      lastActivityAt: thread.lastActivityAt.toISOString(),
      messageCount:   thread.messageCount,
      subject:        thread.subject,
      source:         thread.source,
    },
  );

  // ── 2. Commitments ─────────────────────────────────────────────────────
  const commitments: CanonicalCommitment[] = intent.commitments.map(c => ({
    commitmentId:        deriveCommitmentId(c.sourceMessageId, c.quotedSentence),
    quotedSentence:      c.quotedSentence,
    text:                c.text,
    direction:           c.direction,
    counterpartyAddress: c.counterpartyAddress,
    dueAt:               c.dueAt,
    status:              c.suggestedStatus ?? 'open',
    createdAt:           receivedAtByMessageId.get(c.sourceMessageId) ?? now,
    closedAt:            null,
    sourceMessageId:     c.sourceMessageId,
    sourceThreadId:      c.sourceThreadId,
    fulfilledByMessageId: null,
  }));

  if (commitments.length > 0) {
    await db.collection('commitments').bulkWrite(
      commitments.map(c => ({
        updateOne: {
          filter: { commitmentId: c.commitmentId },
          update: { $set: c },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (c:Commitment { commitmentId: r.commitmentId })
       SET c.text                = r.text,
           c.direction           = r.direction,
           c.counterpartyAddress = r.counterpartyAddress,
           c.dueAt               = r.dueAt,
           c.status              = r.status,
           c.sourceMessageId     = r.sourceMessageId,
           c.sourceThreadId      = r.sourceThreadId
       WITH c, r
       MATCH (e:Email { messageId: r.sourceMessageId })
       MERGE (e)-[:MADE_COMMITMENT]->(c)`,
      {
        rows: commitments.map(c => ({
          commitmentId:        c.commitmentId,
          text:                c.text,
          direction:           c.direction,
          counterpartyAddress: c.counterpartyAddress,
          dueAt:               c.dueAt?.toISOString() ?? null,
          status:              c.status,
          sourceMessageId:     c.sourceMessageId,
          sourceThreadId:      c.sourceThreadId,
        })),
      },
    );
  }

  // ── 3. Questions ───────────────────────────────────────────────────────
  const questions: CanonicalQuestion[] = intent.questions.map(q => ({
    questionId:      deriveQuestionId(q.sourceMessageId, q.quotedSentence),
    quotedSentence:  q.quotedSentence,
    text:            q.text,
    askedByAddress:  q.askedByAddress,
    askedAt:         q.askedAt,
    status:          q.suggestedStatus ?? 'open',
    createdAt:       receivedAtByMessageId.get(q.sourceMessageId) ?? now,
    closedAt:        null,
    sourceMessageId: q.sourceMessageId,
    sourceThreadId:  q.sourceThreadId,
    answeredByMessageId: null,
  }));

  if (questions.length > 0) {
    await db.collection('questions').bulkWrite(
      questions.map(q => ({
        updateOne: {
          filter: { questionId: q.questionId },
          update: { $set: q },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (q:Question { questionId: r.questionId })
       SET q.text             = r.text,
           q.askedByAddress   = r.askedByAddress,
           q.askedAt          = r.askedAt,
           q.status           = r.status,
           q.sourceMessageId  = r.sourceMessageId,
           q.sourceThreadId   = r.sourceThreadId
       WITH q, r
       MATCH (e:Email { messageId: r.sourceMessageId })
       MERGE (e)-[:ASKED_QUESTION]->(q)`,
      {
        rows: questions.map(q => ({
          questionId:      q.questionId,
          text:            q.text,
          askedByAddress:  q.askedByAddress,
          askedAt:         q.askedAt.toISOString(),
          status:          q.status,
          sourceMessageId: q.sourceMessageId,
          sourceThreadId:  q.sourceThreadId,
        })),
      },
    );
  }

  // ── 4. Action items ────────────────────────────────────────────────────
  const actions: CanonicalActionItem[] = intent.actions.map(a => ({
    actionId:        deriveActionId(a.sourceMessageId, a.text),
    text:            a.text,
    ownedByMe:       a.ownedByMe,
    dueAt:           a.dueAt,
    status:          'open',
    createdAt:       receivedAtByMessageId.get(a.sourceMessageId) ?? now,
    closedAt:        null,
    sourceMessageId: a.sourceMessageId,
    sourceThreadId:  a.sourceThreadId,
    scheduledAsEventId: null,
  }));

  if (actions.length > 0) {
    await db.collection('action_items').bulkWrite(
      actions.map(a => ({
        updateOne: {
          filter: { actionId: a.actionId },
          update: { $set: a },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (a:ActionItem { actionId: r.actionId })
       SET a.text            = r.text,
           a.ownedByMe       = r.ownedByMe,
           a.dueAt           = r.dueAt,
           a.status          = r.status,
           a.sourceMessageId = r.sourceMessageId,
           a.sourceThreadId  = r.sourceThreadId
       WITH a, r
       MATCH (e:Email { messageId: r.sourceMessageId })
       MERGE (e)-[:SPAWNED_ACTION]->(a)`,
      {
        rows: actions.map(a => ({
          actionId:        a.actionId,
          text:            a.text,
          ownedByMe:       a.ownedByMe,
          dueAt:           a.dueAt?.toISOString() ?? null,
          status:          a.status,
          sourceMessageId: a.sourceMessageId,
          sourceThreadId:  a.sourceThreadId,
        })),
      },
    );
  }

  // ── 5. Closures — flip open commitments/questions to closed when a
  //      later message in this thread fulfilled/answered them.
  let closuresApplied = 0;
  const newestMessageId = thread.threadId; // resolved below to latest in thread
  // Find the latest message in this batch — closure timestamp + edge target.
  let latestMessageId = '';
  let latestAt = new Date(0);
  for (const [mid, at] of receivedAtByMessageId) {
    if (at > latestAt) { latestAt = at; latestMessageId = mid; }
  }

  if (latestMessageId) {
    if (intent.closures.fulfilledCommitmentSourceMessageIds.length > 0) {
      const r = await db.collection('commitments').updateMany(
        {
          sourceMessageId: { $in: intent.closures.fulfilledCommitmentSourceMessageIds },
          status: 'open',
        },
        { $set: { status: 'met', closedAt: latestAt, fulfilledByMessageId: latestMessageId } },
      );
      closuresApplied += r.modifiedCount ?? 0;
      if ((r.modifiedCount ?? 0) > 0) {
        await graphWrite(
          tenantId,
          `UNWIND $sourceMessageIds AS smid
           MATCH (e:Email { messageId: smid })-[:MADE_COMMITMENT]->(c:Commitment)
           WHERE c.status = 'met'
           MATCH (closer:Email { messageId: $closer })
           MERGE (c)-[:FULFILLED_BY]->(closer)
           SET c.status = 'met'`,
          { sourceMessageIds: intent.closures.fulfilledCommitmentSourceMessageIds, closer: latestMessageId },
        );
      }
    }
    if (intent.closures.answeredQuestionSourceMessageIds.length > 0) {
      const r = await db.collection('questions').updateMany(
        {
          sourceMessageId: { $in: intent.closures.answeredQuestionSourceMessageIds },
          status: 'open',
        },
        { $set: { status: 'answered', closedAt: latestAt, answeredByMessageId: latestMessageId } },
      );
      closuresApplied += r.modifiedCount ?? 0;
      if ((r.modifiedCount ?? 0) > 0) {
        await graphWrite(
          tenantId,
          `UNWIND $sourceMessageIds AS smid
           MATCH (e:Email { messageId: smid })-[:ASKED_QUESTION]->(q:Question)
           WHERE q.status = 'answered'
           MATCH (closer:Email { messageId: $closer })
           MERGE (q)-[:ANSWERED_BY]->(closer)
           SET q.status = 'answered'`,
          { sourceMessageIds: intent.closures.answeredQuestionSourceMessageIds, closer: latestMessageId },
        );
      }
    }
  }

  // ── 6. Email → Thread edges (one MERGE per message) ────────────────────
  if (receivedAtByMessageId.size > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (e:Email  { messageId: pair.messageId })
       MATCH (t:Thread { threadId:  pair.threadId  })
       MERGE (e)-[:IN_THREAD]->(t)`,
      {
        pairs: Array.from(receivedAtByMessageId.keys()).map(mid => ({
          messageId: mid,
          threadId:  thread.threadId,
        })),
      },
    );
  }

  // Silence unused — kept for future "topic edge target" use.
  void newestMessageId;

  return {
    threadsWritten:     1,
    commitmentsWritten: commitments.length,
    questionsWritten:   questions.length,
    actionsWritten:     actions.length,
    closuresApplied,
  };
}
