/**
 * Finance persistence — Holded / R365 / QuickBooks / Xero transactions.
 *
 * Aligns with the pre-existing canonical/finance.ts shape (debit/credit,
 * postingDate, accountId, partyType) and writes to:
 *   - Mongo `transactions` collection (declared in schema.ts ENTITIES)
 *   - FalkorDB `:Transaction` graph nodes (declared in same)
 *   - Mongo `parties` collection (synthesized from partyId/partyName/partyType)
 *   - FalkorDB `:Party` graph nodes + `(:Transaction)-[:WITH_PARTY]->(:Party)` edges
 *
 * AP-02 isolation: every operation goes through tenantId-scoped accessors.
 */

import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type { CanonicalTransaction } from './finance.js';
import type { CanonicalParty } from './types.js';

export interface PersistFinanceResult {
  transactionsWritten: number;
  partiesUpserted:     number;
  edgesWritten:        number;
}

export async function persistFinanceTransactions(opts: {
  tenantId:     TenantId;
  transactions: CanonicalTransaction[];
}): Promise<PersistFinanceResult> {
  const { tenantId, transactions } = opts;
  if (transactions.length === 0) {
    return { transactionsWritten: 0, partiesUpserted: 0, edgesWritten: 0 };
  }

  // Derive Party rows from each transaction's (partyId, partyName, partyType).
  const partyById = new Map<string, CanonicalParty>();
  for (const t of transactions) {
    if (!t.partyId) continue;
    const namespacedId = `${t.source}:${t.partyId}`;
    const existing = partyById.get(namespacedId);
    if (!existing || t.date > existing.lastSeenAt) {
      partyById.set(namespacedId, {
        partyId:    namespacedId,
        name:       t.partyName ?? t.partyId,
        email:      null,
        kind:       t.partyType === 'vendor' ? 'supplier'
                  : t.partyType === 'customer' ? 'customer'
                  : 'other',
        source:     t.source,
        lastSeenAt: t.date,
        raw:        {},
      });
    }
  }
  const parties = Array.from(partyById.values());

  const db = await getTenantDb(tenantId);

  // ── 1. Mongo: parties (referential integrity at the row layer) ─────────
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

  // ── 2. Mongo: transactions ─────────────────────────────────────────────
  await db.collection('transactions').bulkWrite(
    transactions.map(t => ({
      updateOne: {
        filter: { transactionId: t.transactionId },
        update: { $set: t },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  // ── 3 + 4. FalkorDB: MERGE :Party + :Transaction ──────────────────────
  if (parties.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $parties AS p
       MERGE (party:Party { partyId: p.partyId })
       SET party.name       = p.name,
           party.kind       = p.kind,
           party.source     = p.source,
           party.lastSeenAt = p.lastSeenAt`,
      {
        parties: parties.map(p => ({
          partyId:    p.partyId,
          name:       p.name,
          kind:       p.kind,
          source:     p.source,
          lastSeenAt: p.lastSeenAt.toISOString(),
        })),
      },
    );
  }

  await graphWrite(
    tenantId,
    `UNWIND $txns AS t
     MERGE (tx:Transaction { transactionId: t.transactionId })
     SET tx.date       = t.date,
         tx.amount     = t.amount,
         tx.debit      = t.debit,
         tx.credit     = t.credit,
         tx.currency   = t.currency,
         tx.type       = t.type,
         tx.accountId  = t.accountId,
         tx.partyName  = t.partyName,
         tx.partyType  = t.partyType,
         tx.source     = t.source`,
    {
      txns: transactions.map(t => ({
        transactionId: t.transactionId,
        date:          t.date.toISOString(),
        amount:        t.amount,
        debit:         t.debit,
        credit:        t.credit,
        currency:      t.currency,
        type:          t.type,
        accountId:     t.accountId,
        partyName:     t.partyName,
        partyType:     t.partyType,
        source:        t.source,
      })),
    },
  );

  // ── 5. FalkorDB: WITH_PARTY edges ─────────────────────────────────────
  const txnsWithParty = transactions.filter(t => t.partyId !== null);
  let edgesWritten = 0;
  if (txnsWithParty.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (tx:Transaction { transactionId: pair.transactionId })
       MATCH (party:Party    { partyId:       pair.partyId })
       MERGE (tx)-[:WITH_PARTY]->(party)`,
      {
        pairs: txnsWithParty.map(t => ({
          transactionId: t.transactionId,
          partyId:       `${t.source}:${t.partyId}`,
        })),
      },
    );
    edgesWritten = txnsWithParty.length;
  }

  return {
    transactionsWritten: transactions.length,
    partiesUpserted:     parties.length,
    edgesWritten,
  };
}
