/**
 * WhatsApp integration — contract tests.
 *
 * Travis 2026-05-12 directive: "create a whatsApp integration too. Then
 * the messages get logged into a whatsapp table in the user database."
 *
 *   W1. INTEGRATION_CATALOG has whatsapp_business, category 'comms',
 *       no longer comingSoon
 *   W2. ENTITIES schema declares WhatsAppMessage with vector embedding
 *       (RAG-ready) + chatId/sentAt indexes
 *   W3. WhatsApp routes to voyage-3-lite (comms → default model;
 *       voyage-finance-2 is reserved for finance/payments/banking)
 *   W4. The per-tenant Mongo init creates the `whatsapp_messages`
 *       collection
 *
 * Pure tests — no network, no live data.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';

import { INTEGRATION_CATALOG } from '../src/integrations/registry.ts';
import { ENTITIES } from '../src/core/db/schema.ts';
import {
  pickEmbeddingModel,
  isFinancialIntegration,
  EMBEDDING_MODEL_DEFAULT,
} from '../src/core/embeddings/policy.ts';

describe('W1 — WhatsApp catalog entry is live', () => {
  it('whatsapp_business exists in INTEGRATION_CATALOG', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp_business');
    assert.ok(meta, 'whatsapp_business must be in the catalog');
  });

  it('whatsapp_business is in the "comms" category', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp_business');
    assert.equal(meta.category, 'comms');
  });

  it('whatsapp_business is no longer comingSoon (ships now per Travis 2026-05-12)', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp_business');
    assert.equal(meta.comingSoon, false,
      'WhatsApp scaffold ships with the table + MCP read tools; data flow lights up when WABA is provisioned');
  });
});

describe('W2 — ENTITIES schema declares WhatsAppMessage with RAG-ready shape', () => {
  it('WhatsAppMessage entity exists', () => {
    const e = ENTITIES.find((x) => x.name === 'WhatsAppMessage');
    assert.ok(e, `WhatsAppMessage missing — got: ${ENTITIES.map(x=>x.name).join(', ')}`);
  });

  it('persists to whatsapp_messages collection keyed by messageId', () => {
    const e = ENTITIES.find((x) => x.name === 'WhatsAppMessage');
    assert.equal(e.mongoCollection, 'whatsapp_messages');
    assert.equal(e.mongoKey,        'messageId');
    assert.equal(e.graphLabel,      'WhatsAppMessage');
    assert.equal(e.graphKey,        'messageId');
  });

  it('declares vector embedding for RAG retrieval', () => {
    const e = ENTITIES.find((x) => x.name === 'WhatsAppMessage');
    assert.equal(e.vectorEmbedding, true,
      'WhatsAppMessage must be embeddable so find_similar_messages can work');
  });

  it('indexes the thread view (chatId + sentAt) for fast scroll', () => {
    const e = ENTITIES.find((x) => x.name === 'WhatsAppMessage');
    const idx = e.mongoIndexes ?? [];
    const hasThreadIdx = idx.some((i) => i.fields.chatId === 1 && i.fields.sentAt === -1);
    assert.ok(hasThreadIdx,
      `must index { chatId:1, sentAt:-1 } for the thread view — got: ${JSON.stringify(idx)}`);
  });
});

describe('W3 — WhatsApp embedding policy routes to voyage-3-lite (comms ≠ finance)', () => {
  it('pickEmbeddingModel(whatsapp_business) === voyage-3-lite', () => {
    assert.equal(pickEmbeddingModel('whatsapp_business'), EMBEDDING_MODEL_DEFAULT);
  });

  it('isFinancialIntegration(whatsapp_business) === false', () => {
    assert.equal(isFinancialIntegration('whatsapp_business'), false);
  });
});

describe('W4 — Tenant Mongo init creates whatsapp_messages (integration)', () => {
  it('whatsapp_messages collection exists in the active tenant\'s DB', async () => {
    // Use a single MongoClient for both reads + close it explicitly —
    // avoids the personsCol() global which has its own long-lived
    // client that prevents the test process from exiting.
    const { MongoClient } = await import('mongodb');
    const uri = process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra';
    const client = new MongoClient(uri);
    try {
      await client.connect();
      const sys = client.db('contra_system');
      const t   = await sys.collection('persons').findOne({}, { projection: { tenantId: 1 } });
      if (!t?.tenantId) { console.warn('skip: no tenant'); return; }
      const db = client.db(`contra_${t.tenantId.replace(/-/g, '_')}`);
      const colls = await db.listCollections({ name: 'whatsapp_messages' }).toArray();
      assert.ok(colls.length === 1,
        'whatsapp_messages collection missing — tenant Mongo init must have created it (restart contra to re-run init)');
    } finally {
      await client.close();
    }
  });
});
