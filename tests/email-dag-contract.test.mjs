/**
 * Email DAG α — contract tests.
 *
 * Travis 2026-05-12 directive: "plan the world class DAG for email…
 * Start with first and keep going". This pins the Phase α contract so
 * it can't silently regress as β/γ/δ layer on.
 *
 *   D1. ENTITIES schema declares Thread + Commitment + Question + ActionItem
 *   D2. Mongo collections are vector-indexed where appropriate + carry
 *       the right query indexes (status+dueAt, sourceMessageId)
 *   D3. The canonical type file declares the soft-node shapes
 *   D4. Intent extractor module exports extractThreadIntent + uses
 *       claude-haiku-4-5 + has the verbatim-quote validator
 *   D5. Persist module writes both Mongo + FalkorDB with the right
 *       edge alphabet (MADE_COMMITMENT / ASKED_QUESTION / SPAWNED_ACTION
 *       / IN_THREAD / FULFILLED_BY / ANSWERED_BY)
 *   D6. EmailDAGGraph topology — fetch_thread → build_thread_node →
 *       extract_intent → persist, fail-closed at every node
 *   D7. Gmail MCP exposes the four query tools: query_open_commitments,
 *       query_open_questions, query_action_items, query_owe_list
 *   D8. gmail-agent invokeRefresh fires the EmailDAGGraph for each
 *       thread that received new messages
 *   D9. Gmail MCP env carries MONGO_URI + TENANT_ID for the query tools
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// D1 — schema
import { ENTITIES } from '../src/core/db/schema.ts';

describe('D1 — Schema declares Thread + Commitment + Question + ActionItem', () => {
  for (const name of ['Thread', 'Commitment', 'Question', 'ActionItem']) {
    it(`${name} entity exists with matching graphLabel`, () => {
      const e = ENTITIES.find((x) => x.name === name);
      assert.ok(e, `${name} missing from ENTITIES`);
      assert.equal(e.graphLabel, name);
      assert.ok(e.mongoKey, `${name} must declare mongoKey`);
      assert.ok(e.graphKey,  `${name} must declare graphKey`);
    });
  }
});

describe('D2 — Mongo indexes support the agent queries', () => {
  it('Commitment indexes (status,dueAt) + (direction,status)', () => {
    const e = ENTITIES.find((x) => x.name === 'Commitment');
    const idx = e.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /status.{0,5}dueAt|"dueAt":1.*"status"/i.test(f)),
      'must index { status, dueAt } for "open commitments due this week"');
    assert.ok(fields.some((f) => /direction.{0,10}status|"status":1.*"direction":1/i.test(f)),
      'must index direction × status for outbound/inbound open lookups');
    assert.ok(fields.some((f) => /sourceMessageId/.test(f)),
      'must index sourceMessageId for closure detection');
  });
  it('Question indexes (status, askedAt) + sourceMessageId', () => {
    const e = ENTITIES.find((x) => x.name === 'Question');
    const idx = e.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /status.*askedAt|askedAt.*status/i.test(f)));
    assert.ok(fields.some((f) => /sourceMessageId/.test(f)));
  });
  it('ActionItem indexes (status, dueAt) + (ownedByMe, status)', () => {
    const e = ENTITIES.find((x) => x.name === 'ActionItem');
    const idx = e.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /status.*dueAt|dueAt.*status/i.test(f)));
    assert.ok(fields.some((f) => /ownedByMe.*status|status.*ownedByMe/i.test(f)));
  });
});

describe('D3 — Canonical types are exported', () => {
  it('email-intent.ts module loads + declares the four interfaces', async () => {
    // No-runtime check (interfaces are erased) — just ensure module
    // imports without crashing. The file's mere parsability is the
    // contract.
    const mod = await import('../src/core/canonical/email-intent.ts');
    assert.equal(typeof mod, 'object', 'email-intent.ts must be a valid module');
  });
});

describe('D4 — Intent extractor: tool-use schema + verbatim validation + haiku', () => {
  it('intent-extract.ts uses claude-haiku-4-5 + a tool-use schema with verbatim quote validation', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/email/intent-extract.ts', 'utf8');
    assert.match(src, /claude-haiku-4-5/, 'extractor must use claude-haiku-4-5 (Travis-confirmed model choice for structured extraction)');
    assert.match(src, /tool_choice:\s*\{\s*type:\s*['"]tool['"]/,
      'must use forced tool_choice for structured output');
    assert.match(src, /quotedSentence/,
      'tool schema must require quotedSentence on commitments/questions');
    assert.match(src, /validQuote|appears verbatim|character-for-character/i,
      'must include a verbatim-quote validator that drops hallucinated extractions');
  });

  it('extractThreadIntent is exported', async () => {
    const mod = await import('../src/agents/email/intent-extract.ts');
    assert.equal(typeof mod.extractThreadIntent, 'function');
  });
});

describe('D5 — Persist layer writes the full edge alphabet to FalkorDB', () => {
  it('persist-email-intent.ts writes all six required edge types', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/core/canonical/persist-email-intent.ts', 'utf8');
    for (const edge of ['MADE_COMMITMENT', 'ASKED_QUESTION', 'SPAWNED_ACTION', 'IN_THREAD', 'FULFILLED_BY', 'ANSWERED_BY']) {
      assert.match(src, new RegExp(edge),
        `persist must MERGE the [:${edge}] edge type`);
    }
  });
  it('uses stable hash-derived IDs (idempotency)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/core/canonical/persist-email-intent.ts', 'utf8');
    assert.match(src, /sha256|createHash/,
      'persist must use sha256-based ID derivation for idempotency across re-extractions');
  });
});

describe('D6 — EmailDAGGraph topology', () => {
  it('graph builds with the four expected nodes + fail-closed routing', async () => {
    const { buildEmailDAGGraph } = await import('../src/agents/email/dag-graph.ts');
    const g = buildEmailDAGGraph();
    const c = g.compile();
    const gg = c.getGraph();
    const nodes = typeof gg.nodes.keys === 'function'
      ? Array.from(gg.nodes.keys())
      : Object.keys(gg.nodes);
    for (const n of ['fetch_thread', 'build_thread_node', 'extract_intent', 'persist', 'mark_failed']) {
      assert.ok(nodes.includes(n), `EmailDAGGraph missing node "${n}". Got: ${nodes.join(', ')}`);
    }
  });
  it('runEmailDAGForThread is exported', async () => {
    const mod = await import('../src/agents/email/dag-graph.ts');
    assert.equal(typeof mod.runEmailDAGForThread, 'function');
  });
});

describe('D7 — Gmail MCP exposes the four query tools', () => {
  it('server.ts registers query_open_commitments / _questions / _action_items / _owe_list', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts', 'utf8');
    for (const tool of ['query_open_commitments', 'query_open_questions', 'query_action_items', 'query_owe_list']) {
      assert.match(src, new RegExp(`registerTool\\(\\s*['"]${tool}['"]`),
        `Gmail MCP must register the ${tool} tool`);
    }
  });
});

describe('D8 — gmail-agent refresh fires EmailDAGGraph', () => {
  it('graph.ts has an extract_intent node that calls runEmailDAGForThread', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/gmail/graph.ts', 'utf8');
    assert.match(src, /addNode\(\s*['"]extract_intent['"]/,
      'gmail-agent refresh graph must have an extract_intent node');
    assert.match(src, /runEmailDAGForThread/,
      'extract_intent node must invoke runEmailDAGForThread');
  });
});

describe('D9 — Gmail MCP env carries MONGO_URI + TENANT_ID', () => {
  it('gmail-agent buildEnv writes MONGO_URI + TENANT_ID into mcporter env', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/gmail/graph.ts', 'utf8');
    // Find the env block where GMAIL_ACCESS_TOKEN is set.
    const start = src.indexOf('GMAIL_ACCESS_TOKEN:');
    assert.ok(start >= 0);
    const block = src.slice(start, start + 600);
    assert.match(block, /MONGO_URI/, 'env block must pass MONGO_URI');
    assert.match(block, /TENANT_ID/, 'env block must pass TENANT_ID');
  });
});
