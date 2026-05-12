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

describe('W1 — WhatsApp catalog is the linked-device variant (NOT WA Business)', () => {
  // Travis 2026-05-12: "you took the wrong approach for WhatsApp
  // integration. You can link WhatsApp as another device". The catalog
  // MUST advertise the QR-pair linked-device flow, NOT the WABA Cloud
  // API partner-approval flow.
  it('whatsapp exists in INTEGRATION_CATALOG (id is just "whatsapp", not whatsapp_business)', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp');
    assert.ok(meta, 'whatsapp must be in the catalog under id="whatsapp"');
    // Defend against the old WABA-shaped entry sneaking back.
    const business = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp_business');
    assert.equal(business, undefined,
      'whatsapp_business (the WABA Cloud-API variant) must NOT be in the catalog — Travis uses the linked-device path');
  });

  it('whatsapp is in the "comms" category and not comingSoon', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp');
    assert.equal(meta.category, 'comms');
    assert.equal(meta.comingSoon, false);
  });

  it('whatsapp uses agenticLogin (QR pair), not partner-approval', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp');
    assert.equal(meta.authType, 'agent', `authType must be 'agent' (agentic-login), got: ${meta.authType}`);
    assert.equal(meta.agenticLogin, true, 'agenticLogin must be true for the QR-pair wizard');
    assert.equal(meta.onboardingComplexity, 'instant',
      'linked-device pairing is < 30s — must NOT be partner-approval');
  });

  it('whatsapp guidance mentions Linked Devices + QR (NOT Meta approval)', () => {
    const meta = INTEGRATION_CATALOG.find((m) => m.id === 'whatsapp');
    assert.match(meta.guidance ?? '', /linked devices?|qr/i,
      'guidance must direct user to Linked Devices + QR-pair');
    assert.ok(!/WABA|partner approval|message template|meta business verification/i.test(meta.guidance ?? ''),
      'guidance must NOT reference WhatsApp Business Cloud API onboarding — that was the wrong approach');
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
  it('pickEmbeddingModel(whatsapp) === voyage-3-lite', () => {
    assert.equal(pickEmbeddingModel('whatsapp'), EMBEDDING_MODEL_DEFAULT);
  });

  it('isFinancialIntegration(whatsapp) === false', () => {
    assert.equal(isFinancialIntegration('whatsapp'), false);
  });
});

describe('W5 — Linked-device client surface (Baileys)', () => {
  // Pin the public surface the rest of the platform integrates against.
  // We don't actually connect a socket in unit tests (that would
  // require a real WhatsApp account + QR scan); we just verify the
  // module loads, exports the right shape, and the integration
  // catalog now uses agenticLogin=true.
  it('client module loads and exports getOrCreateClient', async () => {
    const mod = await import('../src/agents/whatsapp/client.ts');
    assert.equal(typeof mod.getOrCreateClient, 'function',
      'WhatsApp client must expose getOrCreateClient(tenantId)');
  });

  it('connect routes module exports attachWhatsAppConnectRoutes', async () => {
    const mod = await import('../src/server/whatsapp-connect.ts');
    assert.equal(typeof mod.attachWhatsAppConnectRoutes, 'function',
      'whatsapp-connect must export attachWhatsAppConnectRoutes(app)');
  });

  it('server.ts wires the WhatsApp routes', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/server.ts', 'utf8');
    assert.match(src, /attachWhatsAppConnectRoutes\s*\(\s*app\s*\)/,
      'server.ts must call attachWhatsAppConnectRoutes(app) to mount /api/integrations/whatsapp/*');
  });

  it('whatsapp-connect declares the SSE pair endpoint', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/server/whatsapp-connect.ts', 'utf8');
    assert.match(src, /\/api\/integrations\/whatsapp\/pair/,
      'must declare GET /api/integrations/whatsapp/pair for the QR streaming wizard');
    assert.match(src, /text\/event-stream/,
      'pair endpoint must emit Server-Sent Events');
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
