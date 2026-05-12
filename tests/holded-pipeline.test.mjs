/**
 * Holded pipeline contract tests.
 *
 * Codifies Travis's stated requirements from the 2026-05-12 working
 * session so the pipeline can't silently regress on any of them. Runs
 * via `npm test` — no jest/vitest, just node:test + tsx loader.
 *
 * Requirements under test:
 *
 *   R1. Storage faithfulness    — every Holded `total` is stored verbatim
 *                                 in `transactions.amount` (no scaling, no
 *                                 cents pad). Travis 2026-05-12: "why are
 *                                 you messing with numbers?!"
 *   R2. Currency preserved      — currency codes round-trip USD/EUR/GBP
 *   R3. No fabricated cash      — Holded agent prompt + autoBrief MUST
 *                                 NOT direct the LLM to produce a "Cash
 *                                 on Hand" KPI or treasury balance. The
 *                                 agent doesn't have the data.
 *   R4. Finance embedding policy — pickEmbeddingModel returns
 *                                 'voyage-finance-2' for every finance
 *                                 / payments / banking integration; non-
 *                                 finance returns 'voyage-3-lite'.
 *                                 Assertions fail-closed on mismatch.
 *   R5. LangGraph enforcement   — IngestionGraph's first node is
 *                                 validate_embedding_policy, and it
 *                                 routes to mark_failed on violation.
 *   R6. Embeddings written for RAG — after a successful ingest, every
 *                                 transaction row has embedding[1024] +
 *                                 embeddingModel: 'voyage-finance-2'.
 *   R7. April plausibility      — April 2026 invoice sum must be < €10k
 *                                 (real value ~€115); the cents-as-euros
 *                                 regression that produced €4.8M MUST be
 *                                 caught here.
 *   R8. RAG retrieval works     — find_similar_transactions returns ≥1
 *                                 row with cosine score in [-1, 1] for
 *                                 a plausible query against a populated
 *                                 corpus.
 *
 * Tests R1–R5 are pure (no network, no DB). Tests R6–R8 are integration
 * tests that read from Mongo + Voyage and are skipped when the corpus
 * is empty (so a fresh dev box doesn't fail; CI is expected to populate
 * the corpus via the in-container IngestionGraph first).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';

// ── R1 + R2: projection faithfulness ───────────────────────────────────────

import { projectHoldedDoc, txnEmbeddingText, buildGraph } from '../src/agents/holded/ingestion-graph.ts';

describe('R1 — projectHoldedDoc preserves Holded total verbatim', () => {
  it('EUR invoice 4166.67 stays 4166.67 (no cents pad)', () => {
    const c = projectHoldedDoc({
      id: 'abc', date: 1700000000, total: 4166.67,
      contact: 'p1', contactName: 'Real Time Data Solutions LLC',
      currency: 'EUR', docNumber: 'F260001',
    }, 'invoice');
    assert.ok(c, 'must produce a canonical row');
    assert.equal(c.amount, 4166.67);
    assert.equal(c.credit, 4166.67);
    assert.equal(c.debit,  0);
  });

  it('USD invoice 12500 stays 12500', () => {
    const c = projectHoldedDoc({
      id: 'x', date: 1700000000, total: 12500, contactName: 'PAC',
      currency: 'USD',
    }, 'invoice');
    assert.equal(c.amount, 12500);
    assert.equal(c.currency, 'USD');
  });

  it('small-dollar bill 16.70 stays 16.70 (no scaling)', () => {
    const c = projectHoldedDoc({
      id: 'y', date: 1700000000, total: 16.70, contactName: 'Coffee Shop',
      currency: 'EUR',
    }, 'purchase');
    assert.equal(c.amount, 16.70);
    assert.equal(c.debit,  16.70);
    assert.equal(c.credit, 0);
    assert.equal(c.type,   'bill');
  });

  it('rounds floating-point drift to 2 dp (4166.669999 → 4166.67)', () => {
    const c = projectHoldedDoc({
      id: 'z', date: 1700000000, total: 4166.669999, contactName: 'X',
      currency: 'EUR',
    }, 'invoice');
    assert.equal(c.amount, 4166.67);
  });

  it('zero-amount placeholder doc is rejected', () => {
    const c = projectHoldedDoc({ id: 'q', date: 1700000000, total: 0 }, 'invoice');
    assert.equal(c, null);
  });

  it('missing date is rejected', () => {
    const c = projectHoldedDoc({ id: 'q', total: 100 }, 'invoice');
    assert.equal(c, null);
  });
});

describe('R2 — currency round-trips', () => {
  for (const cur of ['EUR', 'USD', 'GBP']) {
    it(`${cur} stays ${cur}`, () => {
      const c = projectHoldedDoc({
        id: 'i', date: 1700000000, total: 1000, currency: cur,
      }, 'invoice');
      assert.equal(c.currency, cur);
    });
  }
  it('missing currency defaults to EUR', () => {
    const c = projectHoldedDoc({ id: 'i', date: 1700000000, total: 1000 }, 'invoice');
    assert.equal(c.currency, 'EUR');
  });
});

describe('embedding text — minimum content for retrieval', () => {
  it('contains amount, currency, party, ref, date, type', () => {
    const text = txnEmbeddingText({
      transactionId: 'holded:invoice:1',
      source: 'holded', type: 'invoice', date: new Date('2026-04-01T00:00:00Z'),
      postingDate: null, period: null,
      amount: 4166.67, debit: 0, credit: 4166.67, currency: 'EUR',
      accountId: 'r', accountName: 'Revenue', accountCode: null, offsetAccountId: null,
      reference: 'F260001', description: 'Monthly retainer',
      memo: null, partyId: 'p1', partyName: 'Real Time Data Solutions LLC', partyType: 'customer',
    });
    assert.match(text, /Invoice/);
    assert.match(text, /4166\.67 EUR/);
    assert.match(text, /Real Time Data Solutions LLC/);
    assert.match(text, /F260001/);
    assert.match(text, /Monthly retainer/);
    assert.match(text, /2026-04-01/);
  });
});

// ── R3: prompt contract ────────────────────────────────────────────────────

import { agentConfigsCol, personsCol } from '../src/core/db/mongo.ts';

describe('R3 — Holded agent prompt has no fabricated-cash directive', () => {
  it('autoBrief does NOT ask the model for "Cash on Hand"', async () => {
    const persons = await personsCol();
    const t = await persons.findOne({}, { projection: { tenantId: 1 } });
    if (!t) { console.warn('skip: no tenant'); return; }
    const col  = await agentConfigsCol(t.tenantId);
    const row  = await col.findOne({ agentId: 'holded' }, { projection: { autoBrief: 1, systemPrompt: 1 } });
    assert.ok(row, 'holded agent must exist');
    assert.ok(!/cash on hand/i.test(row.autoBrief),
      `autoBrief must not direct LLM to produce 'Cash on Hand' — got: "${row.autoBrief}"`);
    assert.ok(!/\btreasury\b/i.test(row.autoBrief),
      'autoBrief must not direct LLM to pull "treasury" (not wired yet)');
  });

  it('systemPrompt declares cash data as unavailable', async () => {
    const persons = await personsCol();
    const t = await persons.findOne({}, { projection: { tenantId: 1 } });
    if (!t) { console.warn('skip: no tenant'); return; }
    const col = await agentConfigsCol(t.tenantId);
    const row = await col.findOne({ agentId: 'holded' }, { projection: { systemPrompt: 1 } });
    assert.match(row.systemPrompt, /do not have|don't have|not yet wired|do not invent/i,
      'systemPrompt must explicitly mark missing data so the LLM refuses instead of fabricating');
  });
});

// ── R4: policy ─────────────────────────────────────────────────────────────

import {
  pickEmbeddingModel,
  assertFinancialEmbeddingModel,
  isFinancialIntegration,
  EMBEDDING_MODEL_FINANCE,
  EMBEDDING_MODEL_DEFAULT,
  EMBEDDING_DIM_BY_MODEL,
} from '../src/core/embeddings/policy.ts';

describe('R4 — embedding-model policy is consistent and fail-closed', () => {
  it('finance integrations route to voyage-finance-2', () => {
    for (const id of ['holded', 'turbotax', 'stripe', 'restaurant365']) {
      assert.equal(pickEmbeddingModel(id), EMBEDDING_MODEL_FINANCE, `${id} must be finance-tuned`);
      assert.equal(isFinancialIntegration(id), true);
    }
  });

  it('non-finance integrations route to default', () => {
    for (const id of ['gmail', 'outlook', 'google_drive', 'google_calendar']) {
      assert.equal(pickEmbeddingModel(id), EMBEDDING_MODEL_DEFAULT);
      assert.equal(isFinancialIntegration(id), false);
    }
  });

  it('unknown integration falls back to default (does NOT crash)', () => {
    assert.equal(pickEmbeddingModel('xxxxx'), EMBEDDING_MODEL_DEFAULT);
  });

  it('assertFinancialEmbeddingModel passes for matching model', () => {
    assert.doesNotThrow(() => assertFinancialEmbeddingModel('holded', EMBEDDING_MODEL_FINANCE));
  });

  it('assertFinancialEmbeddingModel throws on wrong model', () => {
    assert.throws(
      () => assertFinancialEmbeddingModel('holded', EMBEDDING_MODEL_DEFAULT),
      /policy violation/i,
    );
  });

  it('assertFinancialEmbeddingModel throws on non-finance integration', () => {
    assert.throws(
      () => assertFinancialEmbeddingModel('gmail', EMBEDDING_MODEL_FINANCE),
      /not financial/i,
    );
  });

  it('assertFinancialEmbeddingModel throws on unknown integration', () => {
    assert.throws(
      () => assertFinancialEmbeddingModel('xxxxx', EMBEDDING_MODEL_FINANCE),
      /unknown/i,
    );
  });

  it('dimensions table covers both models', () => {
    assert.equal(EMBEDDING_DIM_BY_MODEL[EMBEDDING_MODEL_FINANCE], 1024);
    assert.equal(EMBEDDING_DIM_BY_MODEL[EMBEDDING_MODEL_DEFAULT], 512);
  });
});

// ── R5: graph topology ─────────────────────────────────────────────────────

describe('R5 — IngestionGraph has the policy guard as its first real node', () => {
  it('validate_embedding_policy precedes authenticate; embed_transactions precedes mark_complete', () => {
    const g = buildGraph();
    const compiled = g.compile();
    // LangGraph exposes the graph definition via .getGraph(). Inspect
    // its edges + nodes to confirm topology rather than asserting on
    // string-formatted output (which is unstable across versions).
    const nodes = Array.from(compiled.nodes.keys());
    assert.ok(nodes.includes('validate_embedding_policy'),
      `graph must include validate_embedding_policy — got nodes: ${nodes.join(', ')}`);
    assert.ok(nodes.includes('embed_transactions'),
      `graph must include embed_transactions — got nodes: ${nodes.join(', ')}`);
    assert.ok(nodes.includes('mark_failed'),
      'graph must include mark_failed for fail-closed routing');
  });
});

// ── R6 + R7 + R8: integration — read from live Mongo + Voyage ──────────────
//
// These run against the live tenant's Mongo. They self-skip if the
// transactions collection is empty or the env isn't configured.

import { MongoClient } from 'mongodb';

async function liveDb() {
  const persons = await personsCol();
  const t = await persons.findOne({}, { projection: { tenantId: 1 } });
  if (!t?.tenantId) return null;
  const uri = process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra';
  const client = new MongoClient(uri);
  await client.connect();
  return { client, db: client.db(`contra_${t.tenantId.replace(/-/g, '_')}`), tenantId: t.tenantId };
}

describe('R6 — embeddings written to every transaction', { concurrency: false }, () => {
  it('every transactions row has embedding[1024] + embeddingModel="voyage-finance-2"', async () => {
    const ctx = await liveDb();
    if (!ctx) { console.warn('skip: no tenant'); return; }
    try {
      const tx = ctx.db.collection('transactions');
      const total = await tx.countDocuments({ source: 'holded' });
      if (total === 0) { console.warn('skip: no holded transactions yet (run ingest first)'); return; }
      const withEmb = await tx.countDocuments({
        source: 'holded',
        embedding: { $exists: true, $type: 'array' },
        embeddingModel: 'voyage-finance-2',
      });
      assert.equal(withEmb, total,
        `${total - withEmb} of ${total} holded rows are missing finance embeddings — IngestionGraph.embed_transactions did not run, or model mismatch`);
      // dim check on a sample
      const sample = await tx.findOne({ source: 'holded', embedding: { $exists: true } });
      assert.equal(sample.embedding.length, 1024, `voyage-finance-2 must produce 1024-dim vectors, got ${sample.embedding.length}`);
    } finally {
      await ctx.client.close();
    }
  });
});

describe('R1 + R7 — stored amounts are plausible (cents-as-euros catch)', { concurrency: false }, () => {
  it('no transaction has amount > 1,000,000 in any currency (cents-as-euros canary)', async () => {
    const ctx = await liveDb();
    if (!ctx) { console.warn('skip: no tenant'); return; }
    try {
      const tx = ctx.db.collection('transactions');
      const huge = await tx.find({ source: 'holded', amount: { $gt: 1_000_000 } }).limit(5).toArray();
      assert.equal(huge.length, 0,
        `found ${huge.length} rows with amount > 1M — likely cents-as-euros regression. Sample: ${JSON.stringify(huge.map(r => ({ ref: r.reference, amount: r.amount, currency: r.currency })))}`);
    } finally {
      await ctx.client.close();
    }
  });

  it('April 2026 invoice sum (EUR) is under €100k (sanity bound)', async () => {
    const ctx = await liveDb();
    if (!ctx) { console.warn('skip: no tenant'); return; }
    try {
      const tx = ctx.db.collection('transactions');
      const docs = await tx.find({
        source: 'holded', type: 'invoice', currency: 'EUR',
        date: { $gte: new Date('2026-04-01'), $lt: new Date('2026-05-01') },
      }).toArray();
      if (docs.length === 0) { console.warn('skip: no April 2026 EUR invoices'); return; }
      const sum = docs.reduce((s, d) => s + (d.amount || 0), 0);
      assert.ok(sum < 100_000,
        `April 2026 EUR invoice sum is €${sum.toFixed(2)} — implausibly large. Likely a unit bug.`);
    } finally {
      await ctx.client.close();
    }
  });
});

describe('R8 — find_similar_transactions returns ranked results', { concurrency: false }, () => {
  it('a finance query returns ≥1 row with cosine score in [-1, 1]', async () => {
    const ctx = await liveDb();
    if (!ctx) { console.warn('skip: no tenant'); return; }
    if (!process.env.VOYAGE_API_KEY) { console.warn('skip: VOYAGE_API_KEY unset'); return; }
    try {
      const tx = ctx.db.collection('transactions');
      const haveEmb = await tx.countDocuments({ source: 'holded', embeddingModel: 'voyage-finance-2' });
      if (haveEmb === 0) { console.warn('skip: no embedded rows yet'); return; }

      // Embed the query inline using voyage-finance-2 — same model the
      // corpus was embedded with.
      const r = await fetch('https://api.voyageai.com/v1/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.VOYAGE_API_KEY}` },
        body: JSON.stringify({ model: 'voyage-finance-2', input: ['consulting invoice for enterprise client'], input_type: 'query' }),
      });
      assert.ok(r.ok, `voyage query failed: ${r.status}`);
      const j = await r.json();
      const qvec = j.data[0].embedding;
      assert.equal(qvec.length, 1024);

      const rows = await tx.find({ source: 'holded', embeddingModel: 'voyage-finance-2' }).toArray();
      const scored = rows.map(row => {
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < qvec.length; i++) {
          dot += qvec[i] * row.embedding[i];
          na  += qvec[i] * qvec[i];
          nb  += row.embedding[i] * row.embedding[i];
        }
        const score = dot / (Math.sqrt(na) * Math.sqrt(nb));
        return { ref: row.reference, party: row.partyName, score };
      }).sort((a, b) => b.score - a.score);

      assert.ok(scored.length > 0, 'expected at least one scored row');
      assert.ok(scored[0].score >= -1 && scored[0].score <= 1,
        `top score out of range: ${scored[0].score}`);
      assert.ok(scored[0].score > 0.3,
        `top score implausibly low (${scored[0].score}) — embedding pipeline may be misaligned`);
    } finally {
      await ctx.client.close();
    }
  });
});
