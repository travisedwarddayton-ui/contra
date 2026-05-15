/**
 * Email persistence — gmail / outlook canonical email rows.
 *
 * Aligns with the pre-existing canonical/email.ts shape and writes to:
 *   - Mongo `emails` collection (declared in schema.ts ENTITIES with
 *     vector embedding + `accountId,receivedAt` + `threadId` + `fromAddress`)
 *   - FalkorDB `:Email` graph nodes
 *   - Mongo `parties` collection — sender addresses are derived as `:Party`
 *     rows (kind: 'other')
 *   - FalkorDB `:Party` graph nodes + `(:Email)-[:FROM]->(:Party)` edges
 */

import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type { CanonicalEmail } from './email.js';
import type { CanonicalParty } from './types.js';

export interface PersistEmailsResult {
  emailsWritten:   number;
  partiesUpserted: number;
  edgesWritten:    number;
}

export async function persistCanonicalEmails(opts: {
  tenantId: TenantId;
  emails:   CanonicalEmail[];
}): Promise<PersistEmailsResult> {
  const { tenantId, emails } = opts;
  if (emails.length === 0) {
    return { emailsWritten: 0, partiesUpserted: 0, edgesWritten: 0 };
  }

  const db = await getTenantDb(tenantId);

  // ── 1. Mongo: emails ───────────────────────────────────────────────────
  await db.collection('emails').bulkWrite(
    emails.map(e => ({
      updateOne: {
        filter: { messageId: e.messageId },
        update: { $set: e },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  // ── 2. Derive Party rows from sender addresses ─────────────────────────
  const partyByAddr = new Map<string, CanonicalParty>();
  for (const e of emails) {
    if (!e.fromAddress) continue;
    const partyId = `${e.source}:${e.fromAddress}`;
    const existing = partyByAddr.get(partyId);
    if (!existing || e.receivedAt > existing.lastSeenAt) {
      partyByAddr.set(partyId, {
        partyId,
        name:       e.fromName ?? e.fromAddress,
        email:      e.fromAddress,
        kind:       'other',
        source:     e.source,
        lastSeenAt: e.receivedAt,
        raw:        {},
      });
    }
  }
  const parties = Array.from(partyByAddr.values());

  if (parties.length > 0) {
    await db.collection('parties').bulkWrite(
      parties.map(p => {
        const { lastSeenAt, ...rest } = p;
        return {
          updateOne: {
            filter: { partyId: p.partyId },
            update: { $set: rest, $max: { lastSeenAt: p.lastSeenAt } },
            upsert: true,
          },
        };
      }),
      { ordered: false },
    );
  }

  // ── 3. FalkorDB: MERGE :Email + :Party nodes ──────────────────────────
  //
  // The :Email node now carries the voyage-3-lite embedding (when the
  // refresh's embed node managed to generate one) plus hasAttachments /
  // attachmentCount so callers can filter for "emails with an ICS
  // invite" without round-tripping through Mongo.
  //
  // Travis 2026-05-15 — wires the embedding onto the graph node so
  // future graph-level RAG queries (vector index on :Email.embedding)
  // can return real hits instead of the schema's previous null.
  await graphWrite(
    tenantId,
    `UNWIND $emails AS e
     MERGE (msg:Email { messageId: e.messageId })
     SET msg.accountId       = e.accountId,
         msg.threadId        = e.threadId,
         msg.receivedAt      = e.receivedAt,
         msg.fromAddress     = e.fromAddress,
         msg.subject         = e.subject,
         msg.isRead          = e.isRead,
         msg.source          = e.source,
         msg.hasAttachments  = e.hasAttachments,
         msg.attachmentCount = e.attachmentCount,
         msg.embedding       = e.embedding`,
    {
      emails: emails.map(e => ({
        messageId:       e.messageId,
        accountId:       e.accountId,
        threadId:        e.threadId,
        receivedAt:      e.receivedAt.toISOString(),
        fromAddress:     e.fromAddress,
        subject:         e.subject,
        isRead:          e.isRead,
        source:          e.source,
        hasAttachments:  Boolean(e.hasAttachments),
        attachmentCount: Number(e.attachmentCount ?? 0),
        // Persist embedding only when present. FalkorDB accepts a
        // numeric array as a node property — when we omit/null it,
        // the property is not set (no overwrite of an older successful
        // embedding from a re-fetched message).
        embedding:       e.embedding ?? null,
      })),
    },
  );

  if (parties.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $parties AS p
       MERGE (party:Party { partyId: p.partyId })
       SET party.name       = p.name,
           party.email      = p.email,
           party.kind       = p.kind,
           party.source     = p.source,
           party.lastSeenAt = p.lastSeenAt`,
      {
        parties: parties.map(p => ({
          partyId:    p.partyId,
          name:       p.name,
          email:      p.email,
          kind:       p.kind,
          source:     p.source,
          lastSeenAt: p.lastSeenAt.toISOString(),
        })),
      },
    );
  }

  // ── 4. FalkorDB: (Email)-[:FROM]->(Party) edges ────────────────────────
  let edgesWritten = 0;
  const pairs = emails
    .filter(e => e.fromAddress)
    .map(e => ({ messageId: e.messageId, partyId: `${e.source}:${e.fromAddress}` }));
  if (pairs.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (msg:Email   { messageId: pair.messageId })
       MATCH (party:Party { partyId:   pair.partyId })
       MERGE (msg)-[:FROM]->(party)`,
      { pairs },
    );
    edgesWritten = pairs.length;
  }

  return {
    emailsWritten:   emails.length,
    partiesUpserted: parties.length,
    edgesWritten,
  };
}
