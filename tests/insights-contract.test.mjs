/**
 * Insights agent — contract tests.
 *
 * Travis 2026-05-12 directive: the Insights agent must drive engagement,
 * not just describe traits. It's a "thinking partner" / lifestyle
 * exploration interface that leverages the graph + larger context. OCEAN
 * is the underlying framework, not the user-facing artefact.
 *
 *   I1. autoBrief leads with a HOOK + opportunity, not a profile dump
 *   I2. autoBrief does NOT request a "five-trait report" at open-time
 *   I3. systemPrompt names "opportunity" or "action" — engagement-first
 *   I4. systemPrompt mentions the graph / cross-source connections
 *   I5. systemPrompt requires invitation/follow-up at the end (no dead-end)
 *   I6. Model is Opus 4.7 (psychological synthesis quality matters more
 *       than latency on this agent)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra';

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

function tenantDbName(t) { return `contra_${t.replace(/-/g, '_')}`; }

describe('Insights — engagement-first redesign (Travis 2026-05-12)', () => {
  it('I1 — autoBrief opens with a hook + opportunity, not a profile dump', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'insights' }, { projection: { autoBrief: 1 } });
      if (!cfg) { console.warn('skip: no insights agent'); return; }
      assert.match(cfg.autoBrief, /observation|hook|interesting|notice|specific/i,
        `autoBrief must open with a hook-style observation, got: "${cfg.autoBrief}"`);
      assert.match(cfg.autoBrief, /opportunity|experiment|invitation|action/i,
        `autoBrief must include an opportunity / action component, got: "${cfg.autoBrief}"`);
    });
  });

  it('I2 — autoBrief does NOT trigger a full five-trait report at open', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'insights' }, { projection: { autoBrief: 1 } });
      if (!cfg) return;
      assert.ok(!/score me on each of the five|generate.*OCEAN snapshot|full profile|all five traits/i.test(cfg.autoBrief),
        `autoBrief asks for a full profile dump — that's the OLD shape. Got: "${cfg.autoBrief}"`);
    });
  });

  it('I3 — systemPrompt is engagement-first (names opportunity/action)', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'insights' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /opportunity/i,
        'systemPrompt must contain "opportunity" — every insight must lead to one');
      assert.match(cfg.systemPrompt, /engagement|exploration|invitation|thinking partner/i,
        'systemPrompt must frame the agent as a thinking partner / exploration interface');
    });
  });

  it('I4 — systemPrompt references the graph / cross-source connections', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'insights' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /graph|cross-source|connect.*sources|across.*sources/i,
        'systemPrompt must call out the cross-source graph connections — that is the unique magic');
    });
  });

  it('I5 — systemPrompt requires an invitation / follow-up at the end', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'insights' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /invitation|follow-up|next question|three doors|always end/i,
        'systemPrompt must require an invitation/follow-up — no dead-end answers');
    });
  });

  it('I6 — Insights uses Opus 4.7 (psychology > latency)', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'insights' }, { projection: { model: 1 } });
      if (!cfg) return;
      assert.match(cfg.model, /opus-4-7/i, `Insights must be on Opus 4.7, got: ${cfg.model}`);
    });
  });
});
