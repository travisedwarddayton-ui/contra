#!/usr/bin/env node
/**
 * Wipe + re-ingest Holded for every tenant. Runs from the host (no MCP
 * needed) so dev iteration is fast.
 *
 *   1. Decrypts the per-tenant Holded API key.
 *   2. WIPES the tenant's `transactions` + `parties` collections for
 *      source='holded' (forces a clean slate — eliminates stale cents-
 *      encoded rows from earlier ingest runs).
 *   3. Calls Holded API list_invoices + list_purchases directly.
 *   4. Projects each doc with the SAME projectHoldedDoc the LangGraph uses
 *      (so the test contract covers both paths).
 *   5. Persists via persistFinanceTransactions (Mongo + FalkorDB).
 *   6. Embeds every transaction with voyage-finance-2 (Travis directive).
 *   7. Stamps ingestionStatus=complete.
 *
 * Usage:
 *   node --import tsx scripts/holded-reingest.mjs
 */

import 'dotenv/config';
import { personsCol } from '../src/core/db/mongo.ts';
import { loadCredentials } from '../src/core/integration-credentials.ts';
import { projectHoldedDoc, txnEmbeddingText } from '../src/agents/holded/ingestion-graph.ts';
import { persistFinanceTransactions } from '../src/core/canonical/persist-finance.ts';
import { generateEmbeddingsBatch } from '../src/core/embeddings.ts';
import { pickEmbeddingModel, assertFinancialEmbeddingModel } from '../src/core/embeddings/policy.ts';
import {
  markIngestionPending,
  markIngestionComplete,
  markIngestionFailed,
} from '../src/core/integrations/ingestion-status.ts';
import { MongoClient } from 'mongodb';

const HOLDED_BASE = 'https://api.holded.com/api';

async function holdedFetch(apiKey, path, params = {}) {
  const url = new URL(`${HOLDED_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { headers: { 'key': apiKey, 'accept': 'application/json' } });
  if (!res.ok) throw new Error(`Holded ${res.status} on ${path}: ${await res.text()}`);
  return res.json();
}

async function reingestTenant(tenantId) {
  console.log(`\n[reingest] tenant=${tenantId}`);

  // R4 / R5: enforce policy up front — same guard the LangGraph runs.
  const model = pickEmbeddingModel('holded');
  assertFinancialEmbeddingModel('holded', model);
  console.log(`[reingest] embedding policy OK — ${model}`);

  // Decrypt
  const creds = await loadCredentials(tenantId, 'holded');
  const apiKey = creds?.apiKey;
  if (!apiKey) {
    console.log('[reingest] no holded apiKey — skipping');
    return;
  }

  await markIngestionPending(tenantId, 'holded');

  // Wipe stale rows
  const uri = process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra';
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(`contra_${tenantId.replace(/-/g, '_')}`);
  const wipedTx = await db.collection('transactions').deleteMany({ source: 'holded' });
  const wipedP  = await db.collection('parties').deleteMany({ source: 'holded' });
  console.log(`[reingest] wiped: ${wipedTx.deletedCount} txns, ${wipedP.deletedCount} parties`);

  // Fetch fresh
  try {
    const [invoices, purchases] = await Promise.all([
      holdedFetch(apiKey, '/invoicing/v1/documents/invoice', { limit: 100 }),
      holdedFetch(apiKey, '/invoicing/v1/documents/purchase', { limit: 100 }),
    ]);
    const invArr = Array.isArray(invoices) ? invoices : (invoices?.data ?? []);
    const purArr = Array.isArray(purchases) ? purchases : (purchases?.data ?? []);
    console.log(`[reingest] fetched: ${invArr.length} invoices, ${purArr.length} purchases`);

    const txns = [
      ...invArr.map((r) => projectHoldedDoc(r, 'invoice')).filter(Boolean),
      ...purArr.map((r) => projectHoldedDoc(r, 'purchase')).filter(Boolean),
    ];
    console.log(`[reingest] projected: ${txns.length} canonical transactions`);

    if (txns.length === 0) {
      await markIngestionComplete(tenantId, 'holded', new Date().toISOString().slice(0, 7));
      await client.close();
      return;
    }

    // Persist (Mongo + FalkorDB)
    const r = await persistFinanceTransactions({ tenantId, transactions: txns });
    console.log(`[reingest] persisted: ${r.transactionsWritten} txns, ${r.partiesUpserted} parties, ${r.edgesWritten} edges`);

    // Embed
    const texts = txns.map(txnEmbeddingText);
    const vecs  = await generateEmbeddingsBatch(texts, { model });
    const now = new Date();
    await db.collection('transactions').bulkWrite(
      txns.map((t, i) => ({
        updateOne: {
          filter: { transactionId: t.transactionId },
          update: { $set: { embedding: vecs[i], embeddingModel: model, embeddedAt: now } },
        },
      })),
      { ordered: false },
    );
    console.log(`[reingest] embedded ${txns.length} txns with ${model} (dim=${vecs[0]?.length})`);

    await markIngestionComplete(tenantId, 'holded', new Date().toISOString().slice(0, 7));
    console.log('[reingest] status=complete');
  } catch (err) {
    await markIngestionFailed(tenantId, 'holded', err?.message ?? String(err));
    console.error('[reingest] FAILED:', err?.message ?? err);
    throw err;
  } finally {
    await client.close();
  }
}

const persons = await personsCol();
const tenants = await persons.find({}, { projection: { tenantId: 1 } }).toArray();
console.log(`[reingest] ${tenants.length} tenant(s)`);
let fails = 0;
for (const t of tenants) {
  try { await reingestTenant(t.tenantId); }
  catch (e) { fails++; }
}
console.log(`\n[reingest] done — ${tenants.length - fails} ok, ${fails} failed`);
process.exit(fails === 0 ? 0 : 1);
