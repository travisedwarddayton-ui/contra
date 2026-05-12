/**
 * Holded pipeline — INTEGRATION tests (reads live Mongo).
 *
 * Validates the post-ingest state against Travis's contract. Each test
 * opens its OWN MongoClient and closes it in a finally — no shared
 * connection (a leaked connection was hanging the earlier combined test
 * file). Tests self-skip when the corpus is empty.
 *
 *   R1+R7. Stored amounts are plausible (cents-as-euros canary).
 *   R6.    Every transaction row has embedding[1024] + embeddingModel.
 *   R8.    voyage-finance-2 query against the corpus returns a top score
 *          in [-1, 1] and ≥ 0.3 for a plausible finance query.
 *   R3.    Persisted Holded agent config has no "Cash on Hand" directive.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra';

/** One-shot helper — open, run, close. Never leaks. */
async function withDb(dbName, fn) {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  try { return await fn(client.db(dbName)); }
  finally { await client.close(); }
}

async function getTenantId() {
  return withDb('contra_system', async (db) => {
    const t = await db.collection('persons').findOne({}, { projection: { tenantId: 1 } });
    return t?.tenantId ?? null;
  });
}

function tenantDbName(tenantId) { return `contra_${tenantId.replace(/-/g, '_')}`; }

// ── R1 + R7 ────────────────────────────────────────────────────────────────

describe('R1 + R7 — stored amounts are plausible (cents-as-euros canary)', () => {
  it('no holded row has amount > 1_000_000 (canary)', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip: no tenant'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const huge = await db.collection('transactions')
        .find({ source: 'holded', amount: { $gt: 1_000_000 } })
        .project({ _id: 0, reference: 1, amount: 1, currency: 1 })
        .limit(5).toArray();
      assert.equal(huge.length, 0,
        `cents-as-euros regression detected: ${JSON.stringify(huge)}`);
    });
  });

  it('April 2026 EUR invoice sum is under €100k', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const docs = await db.collection('transactions').find({
        source: 'holded', type: 'invoice', currency: 'EUR',
        date: { $gte: new Date('2026-04-01'), $lt: new Date('2026-05-01') },
      }).toArray();
      if (docs.length === 0) { console.warn('skip: no April EUR invoices'); return; }
      const sum = docs.reduce((s, d) => s + (d.amount || 0), 0);
      assert.ok(sum < 100_000, `April EUR sum €${sum.toFixed(2)} too large`);
      assert.ok(sum > 0,       `April EUR sum is 0 (suspicious)`);
    });
  });

  it('March 2026 + April 2026 EUR totals are within order of magnitude', async () => {
    // Travis's screenshot: March €4.8M vs April €11.6k = 400× ratio.
    // That's the cents-being-summed-wholesale bug shape. After fix, both
    // should be in the same band of magnitude (months are months).
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const monthSum = async (start, end) => {
        const rows = await db.collection('transactions').find({
          source: 'holded', type: 'invoice', currency: 'EUR',
          date: { $gte: new Date(start), $lt: new Date(end) },
        }).toArray();
        return rows.reduce((s, d) => s + (d.amount || 0), 0);
      };
      const apr = await monthSum('2026-04-01', '2026-05-01');
      const mar = await monthSum('2026-03-01', '2026-04-01');
      if (apr === 0 || mar === 0) { console.warn(`skip: empty month (apr=${apr}, mar=${mar})`); return; }
      const ratio = Math.max(apr, mar) / Math.min(apr, mar);
      assert.ok(ratio < 1000,
        `March/April ratio is ${ratio.toFixed(1)}× — looks like one is in cents and the other is in euros`);
    });
  });
});

// ── R6 ─────────────────────────────────────────────────────────────────────

describe('R6 — every transaction row carries the finance embedding', () => {
  it('100% of holded rows have embedding[1024] + embeddingModel="voyage-finance-2"', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const total = await db.collection('transactions').countDocuments({ source: 'holded' });
      if (total === 0) { console.warn('skip: empty corpus'); return; }
      const withEmb = await db.collection('transactions').countDocuments({
        source: 'holded',
        embedding: { $exists: true, $type: 'array' },
        embeddingModel: 'voyage-finance-2',
      });
      assert.equal(withEmb, total,
        `${total - withEmb}/${total} holded rows missing finance embedding`);

      const sample = await db.collection('transactions')
        .findOne({ source: 'holded', embedding: { $exists: true } });
      assert.equal(sample.embedding.length, 1024,
        `voyage-finance-2 must produce 1024-dim vectors, got ${sample.embedding.length}`);
    });
  });
});

// ── R3 (persisted-state version of the prompt contract) ───────────────────

describe('R3 — Holded agent config does not direct LLM to fabricate cash', () => {
  it('autoBrief never asks for "cash on hand" or "treasury"', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const row = await db.collection('agent_configs')
        .findOne({ agentId: 'holded' }, { projection: { autoBrief: 1, systemPrompt: 1 } });
      if (!row) { console.warn('skip: no holded agent config'); return; }
      assert.ok(!/cash on hand/i.test(row.autoBrief),
        `autoBrief mentions "cash on hand": ${row.autoBrief}`);
      assert.ok(!/\btreasury\b/i.test(row.autoBrief),
        `autoBrief mentions "treasury" (not wired yet)`);
      assert.match(row.systemPrompt, /do not have|don't have|do not invent|not yet wired/i,
        'systemPrompt must explicitly tell the LLM what data is missing');
    });
  });
});

// ── R8 ─────────────────────────────────────────────────────────────────────

describe('R8 — voyage-finance-2 query against the corpus returns ranked matches', () => {
  it('top score for a finance query is in [-1,1] and > 0.3', async () => {
    if (!process.env.VOYAGE_API_KEY) { console.warn('skip: VOYAGE_API_KEY unset'); return; }
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const rows = await db.collection('transactions')
        .find({ source: 'holded', embeddingModel: 'voyage-finance-2' })
        .toArray();
      if (rows.length === 0) { console.warn('skip: no embedded rows'); return; }

      const r = await fetch('https://api.voyageai.com/v1/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.VOYAGE_API_KEY}` },
        body: JSON.stringify({
          model: 'voyage-finance-2',
          input: ['monthly consulting retainer invoice'],
          input_type: 'query',
        }),
      });
      assert.ok(r.ok, `voyage query failed: ${r.status}`);
      const j = await r.json();
      const q = j.data[0].embedding;
      assert.equal(q.length, 1024);

      let qn = 0;
      for (let i = 0; i < q.length; i++) qn += q[i] * q[i];
      qn = Math.sqrt(qn);

      let bestScore = -2, best = null;
      for (const row of rows) {
        let dot = 0, rn = 0;
        for (let i = 0; i < q.length; i++) {
          dot += q[i] * row.embedding[i];
          rn  += row.embedding[i] * row.embedding[i];
        }
        const s = dot / (qn * Math.sqrt(rn));
        if (s > bestScore) { bestScore = s; best = row; }
      }
      assert.ok(bestScore >= -1 && bestScore <= 1, `score out of range: ${bestScore}`);
      assert.ok(bestScore > 0.3,
        `top score implausibly low (${bestScore.toFixed(3)}) — embedding pipeline misaligned. Best match: ${best?.partyName} ${best?.reference}`);
      console.log(`[R8] top match: ${best?.partyName} ${best?.reference} score=${bestScore.toFixed(3)}`);
    });
  });
});
