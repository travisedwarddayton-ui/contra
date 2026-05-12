/**
 * Persist cross-graph email links (Phase γ.4).
 *
 * Writes the two link kinds to BOTH stores:
 *
 *   FalkorDB:
 *     (:Email)-[:REFERENCES_EVENT       { matchSource, score, evidence }]->(:CalendarEvent)
 *     (:Email)-[:REFERENCES_TRANSACTION { reference, amountConfirmed,
 *                                         partyConfirmed, confidence }]->(:Transaction)
 *
 *   Mongo `email_links` (RUNTIME_COLLECTIONS): one row per edge,
 *   keyed by composite (messageId, targetKind, targetId). Lets the
 *   MCP query tools enumerate "all emails for event X" without
 *   running Cypher.
 *
 * Idempotent — both MERGE on the composite key. Edge metadata is
 * overwritten on each pass so a stronger signal (e.g., upgraded from
 * vector match to invite match later) replaces the weaker one.
 */

import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type {
  CanonicalEmailEventLink,
  CanonicalEmailTransactionLink,
} from './email-crosslinks.js';

export interface PersistCrossLinksResult {
  eventLinksWritten:       number;
  transactionLinksWritten: number;
}

export async function persistEmailCrossLinks(opts: {
  tenantId:     TenantId;
  eventLinks:   CanonicalEmailEventLink[];
  txnLinks:     CanonicalEmailTransactionLink[];
}): Promise<PersistCrossLinksResult> {
  const { tenantId, eventLinks, txnLinks } = opts;
  const db = await getTenantDb(tenantId);
  let eventLinksWritten = 0;
  let transactionLinksWritten = 0;

  // ── Event links ────────────────────────────────────────────────────────
  if (eventLinks.length > 0) {
    await db.collection('email_links').bulkWrite(
      eventLinks.map(l => ({
        updateOne: {
          filter: { messageId: l.messageId, targetKind: 'CalendarEvent', targetId: l.targetId },
          update: {
            $set: {
              sourceThreadId:  l.sourceThreadId,
              matchSource:     l.matchSource,
              score:           l.score,
              evidence:        l.evidence,
            },
            $setOnInsert: {
              messageId:       l.messageId,
              targetKind:      'CalendarEvent',
              targetId:        l.targetId,
              createdAt:       l.createdAt,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );

    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MATCH (e:Email         { messageId: r.messageId })
       MATCH (v:CalendarEvent { eventId:   r.targetId })
       MERGE (e)-[edge:REFERENCES_EVENT]->(v)
       SET edge.matchSource = r.matchSource,
           edge.score       = r.score,
           edge.evidence    = r.evidence`,
      {
        rows: eventLinks.map(l => ({
          messageId:   l.messageId,
          targetId:    l.targetId,
          matchSource: l.matchSource,
          score:       l.score,
          evidence:    l.evidence,
        })),
      },
    );
    eventLinksWritten = eventLinks.length;
  }

  // ── Transaction links ──────────────────────────────────────────────────
  if (txnLinks.length > 0) {
    await db.collection('email_links').bulkWrite(
      txnLinks.map(l => ({
        updateOne: {
          filter: { messageId: l.messageId, targetKind: 'Transaction', targetId: l.targetId },
          update: {
            $set: {
              sourceThreadId:  l.sourceThreadId,
              reference:       l.reference,
              amountConfirmed: l.amountConfirmed,
              partyConfirmed:  l.partyConfirmed,
              confidence:      l.confidence,
            },
            $setOnInsert: {
              messageId:       l.messageId,
              targetKind:      'Transaction',
              targetId:        l.targetId,
              createdAt:       l.createdAt,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );

    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MATCH (e:Email       { messageId:     r.messageId })
       MATCH (t:Transaction { transactionId: r.targetId })
       MERGE (e)-[edge:REFERENCES_TRANSACTION]->(t)
       SET edge.reference       = r.reference,
           edge.amountConfirmed = r.amountConfirmed,
           edge.partyConfirmed  = r.partyConfirmed,
           edge.confidence      = r.confidence`,
      {
        rows: txnLinks.map(l => ({
          messageId:       l.messageId,
          targetId:        l.targetId,
          reference:       l.reference,
          amountConfirmed: l.amountConfirmed,
          partyConfirmed:  l.partyConfirmed,
          confidence:      l.confidence,
        })),
      },
    );
    transactionLinksWritten = txnLinks.length;
  }

  return { eventLinksWritten, transactionLinksWritten };
}
