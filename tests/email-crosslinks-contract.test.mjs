/**
 * Email DAG γ — contract tests.
 *
 * Phase γ layers cross-graph linking on top of α (intent) and β
 * (clusters). These tests pin the contract so γ/δ can't silently
 * regress it.
 *
 *   D19. transactions.reference index + email_links runtime collection
 *        with the right composite indexes
 *   D20. Canonical email-crosslinks types + tunable constants (EVENT_VECTOR_THRESHOLD,
 *        TRANSACTION_LINK_MIN_CONFIDENCE, EVENT_INVITE_WINDOW_DAYS,
 *        EVENT_VECTOR_WINDOW_DAYS, INVITE_SENDER_PATTERNS, INVITE_SUBJECT_PATTERNS)
 *   D21. extractInvoiceCandidates matches all five supported formats
 *   D22. extractAmounts handles EU (1.234,56) + US (1,234.56) notation
 *   D23. isInviteEmail detects calendar-notification senders + Invitation:/Updated invitation:/Cancelled: subjects;
 *        stripInvitePrefix removes those prefixes
 *   D24. scoreTransactionLink — reference alone = 1 (no link), reference+amount = 2 (link),
 *        all-three = 3 (link); senderMatchesParty domain heuristic
 *   D25. persist-crosslinks merges REFERENCES_EVENT + REFERENCES_TRANSACTION edges
 *   D26. EmailCrossLinkGraph topology — load_unlinked_emails →
 *        link_invites → link_transactions → link_vector_events → persist
 *   D27. Gmail MCP exposes query_event_emails / query_transaction_emails / query_email_context
 *   D28. gmail-agent refresh fires runEmailCrossLinkRefresh in a cross_link node
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ENTITIES, RUNTIME_COLLECTIONS } from '../src/core/db/schema.ts';

describe('D19 — schema: transactions.reference index + email_links runtime collection', () => {
  it('Transaction has a { reference: 1 } index for invoice lookups', () => {
    const txn = ENTITIES.find((e) => e.name === 'Transaction');
    assert.ok(txn, 'Transaction entity must exist');
    const idx = txn.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /"reference":\s*1/.test(f)),
      'Transaction must index { reference: 1 } for γ invoice lookup');
  });
  it('EmailLinks runtime collection exists with composite + (targetKind, targetId) indexes', () => {
    const rt = RUNTIME_COLLECTIONS.find((c) => c.collection === 'email_links');
    assert.ok(rt, 'email_links must be in RUNTIME_COLLECTIONS');
    const fields = rt.indexes.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /messageId.*targetKind|targetKind.*messageId/.test(f)),
      'email_links must index (messageId, targetKind) for query_email_context');
    assert.ok(fields.some((f) => /targetKind.*targetId|targetId.*targetKind/.test(f)),
      'email_links must index (targetKind, targetId) for query_event_emails / query_transaction_emails');
  });
});

describe('D20 — Canonical types + constants', () => {
  it('email-crosslinks.ts loads + exports the tunable constants', async () => {
    const mod = await import('../src/core/canonical/email-crosslinks.ts');
    assert.equal(mod.EVENT_VECTOR_THRESHOLD, 0.80,
      'EVENT_VECTOR_THRESHOLD must be 0.80 (Travis 2026-05-12 calibration)');
    assert.equal(mod.TRANSACTION_LINK_MIN_CONFIDENCE, 2,
      'TRANSACTION_LINK_MIN_CONFIDENCE must be 2 (≥2 of 3 signals)');
    assert.equal(mod.EVENT_INVITE_WINDOW_DAYS, 14);
    assert.equal(mod.EVENT_VECTOR_WINDOW_DAYS, 30);
    assert.ok(Array.isArray(mod.INVITE_SENDER_PATTERNS) && mod.INVITE_SENDER_PATTERNS.length >= 1);
    assert.ok(Array.isArray(mod.INVITE_SUBJECT_PATTERNS) && mod.INVITE_SUBJECT_PATTERNS.length >= 1);
  });
});

describe('D21 — Invoice candidate extraction', () => {
  it('extracts F-2026-1234, FAC-####, INV-####, A-####, RECIBO-#### formats', async () => {
    const { extractInvoiceCandidates } = await import('../src/agents/email/cross-link.ts');
    const body = `
      Hola, te adjunto la factura F-2026-1234.
      También está la FAC-9988 del mes anterior.
      Invoice INV-553421 ships on Tuesday.
      Recibo RECIBO-7788 — pagado.
      Serie A: A-12345.
    `;
    const refs = extractInvoiceCandidates(body);
    assert.ok(refs.includes('F-2026-1234'), `missing F-2026-1234: got ${refs.join(',')}`);
    assert.ok(refs.includes('FAC-9988'),    `missing FAC-9988: got ${refs.join(',')}`);
    assert.ok(refs.includes('INV-553421'),  `missing INV-553421: got ${refs.join(',')}`);
    assert.ok(refs.includes('RECIBO-7788'), `missing RECIBO-7788: got ${refs.join(',')}`);
    assert.ok(refs.includes('A-12345'),     `missing A-12345: got ${refs.join(',')}`);
  });
  it('does not false-positive on bare numeric runs', async () => {
    const { extractInvoiceCandidates } = await import('../src/agents/email/cross-link.ts');
    const body = 'Order shipped 12345 units at $234. Track at 1234567890.';
    assert.equal(extractInvoiceCandidates(body).length, 0,
      'plain numbers must not be misread as invoice references');
  });
  it('matches Holded live-corpus F260001 separator-less format', async () => {
    // Live-test 2026-05-12: 28 of 127 transactions in Travis's Mongo
    // use the Spanish A/R "F" + YYNNNN format (e.g., F260001, F260029)
    // without any separator. The original separator-required regex
    // matched 0 of them.
    const { extractInvoiceCandidates } = await import('../src/agents/email/cross-link.ts');
    const refs = extractInvoiceCandidates('Adjunto factura F260001 y la posterior F260029.');
    assert.ok(refs.includes('F260001'), `missing F260001: got ${refs.join(',')}`);
    assert.ok(refs.includes('F260029'), `missing F260029: got ${refs.join(',')}`);
  });
});

describe('D22 — Amount extraction (EU + US notation)', () => {
  it('parses 1.234,56 (EU) and 1,234.56 (US) into 1234.56', async () => {
    const { extractAmounts } = await import('../src/agents/email/cross-link.ts');
    const eu = extractAmounts('Total: 1.234,56 € — gracias');
    const us = extractAmounts('Total: $1,234.56 — thanks');
    assert.ok(eu.includes(1234.56), `EU notation must yield 1234.56; got ${eu}`);
    assert.ok(us.includes(1234.56), `US notation must yield 1234.56; got ${us}`);
  });
  it('bodyMentionsAmount confirms with ±0.01 tolerance', async () => {
    const { bodyMentionsAmount } = await import('../src/agents/email/cross-link.ts');
    assert.equal(bodyMentionsAmount('Total: 1.234,56 €', 1234.56), true);
    assert.equal(bodyMentionsAmount('Total: $1,234.56', 1234.56), true);
    assert.equal(bodyMentionsAmount('Total: $1,234.56', 9999.99), false);
  });
});

describe('D23 — Invite detection + prefix stripping', () => {
  it('isInviteEmail is subject-first (sender alone NOT enough)', async () => {
    const { isInviteEmail } = await import('../src/agents/email/cross-link.ts');
    // Subject-driven matches — true regardless of sender.
    assert.equal(
      isInviteEmail({ fromAddress: 'someone@example.com', subject: 'Invitation: Q4 review' }),
      true,
    );
    assert.equal(
      isInviteEmail({ fromAddress: 'someone@example.com', subject: 'Updated invitation: Q4 review' }),
      true,
    );
    // Live-test 2026-05-12: Google's "daily agenda" email shares the
    // calendar-notification sender but is NOT an invite. Sender alone
    // must NOT pass.
    assert.equal(
      isInviteEmail({ fromAddress: 'calendar-notification@google.com', subject: 'You have no events scheduled today.' }),
      false,
      'daily-agenda email must not be misclassified as invite',
    );
    // Plain non-invite stays false.
    assert.equal(
      isInviteEmail({ fromAddress: 'colleague@example.com', subject: 'Quick chat about Q4' }),
      false,
    );
  });
  it('stripInvitePrefix removes "Invitation:" + trailing " @ date"', async () => {
    const { stripInvitePrefix } = await import('../src/agents/email/cross-link.ts');
    const cleaned = stripInvitePrefix('Invitation: Q4 contract review @ Mon Jun 1, 10am');
    assert.equal(cleaned, 'Q4 contract review',
      `expected "Q4 contract review", got "${cleaned}"`);
  });
});

describe('D24 — Transaction link scoring', () => {
  it('reference alone = confidence 1 → not linked', async () => {
    const { scoreTransactionLink, shouldLinkTransaction } = await import('../src/agents/email/cross-link.ts');
    const score = scoreTransactionLink({
      emailBody:     'Please see F-2026-1234.',
      senderAddress: 'unrelated@spam.com',
      candidate: { transactionId: 't1', reference: 'F-2026-1234', amount: 1234.56, partyName: 'Acme S.L.' },
    });
    assert.equal(score.confidence, 1);
    assert.equal(shouldLinkTransaction(score), false,
      'reference-only confidence=1 must NOT link');
  });
  it('reference + amount = confidence 2 → linked', async () => {
    const { scoreTransactionLink, shouldLinkTransaction } = await import('../src/agents/email/cross-link.ts');
    const score = scoreTransactionLink({
      emailBody:     'Invoice F-2026-1234 — total 1.234,56 €.',
      senderAddress: 'random@somewhere.com',
      candidate: { transactionId: 't1', reference: 'F-2026-1234', amount: 1234.56, partyName: 'Acme S.L.' },
    });
    assert.equal(score.confidence, 2);
    assert.equal(shouldLinkTransaction(score), true,
      'reference+amount confidence=2 must link');
  });
  it('reference + party = confidence 2 → linked (no amount needed)', async () => {
    const { scoreTransactionLink, shouldLinkTransaction } = await import('../src/agents/email/cross-link.ts');
    const score = scoreTransactionLink({
      emailBody:     'See attached F-2026-1234.',
      senderAddress: 'billing@acme.com',
      candidate: { transactionId: 't1', reference: 'F-2026-1234', amount: 1234.56, partyName: 'Acme Supplies' },
    });
    assert.equal(score.partyConfirmed, true);
    assert.equal(score.confidence, 2);
    assert.equal(shouldLinkTransaction(score), true);
  });
  it('all three signals → confidence 3', async () => {
    const { scoreTransactionLink } = await import('../src/agents/email/cross-link.ts');
    const score = scoreTransactionLink({
      emailBody:     'Invoice F-2026-1234 — total $1,234.56.',
      senderAddress: 'billing@acme.com',
      candidate: { transactionId: 't1', reference: 'F-2026-1234', amount: 1234.56, partyName: 'Acme Supplies' },
    });
    assert.equal(score.confidence, 3);
  });
});

describe('D25 — Persist layer writes the γ edges', () => {
  it('persist-crosslinks.ts merges REFERENCES_EVENT + REFERENCES_TRANSACTION', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/core/canonical/persist-crosslinks.ts',
      'utf8',
    );
    assert.match(src, /REFERENCES_EVENT/,       'persist must MERGE [:REFERENCES_EVENT]');
    assert.match(src, /REFERENCES_TRANSACTION/, 'persist must MERGE [:REFERENCES_TRANSACTION]');
    assert.match(src, /email_links/,            'persist must write to the email_links mirror collection');
  });
});

describe('D26 — EmailCrossLinkGraph topology', () => {
  it('graph builds with the five expected nodes + mark_failed', async () => {
    const { buildEmailCrossLinkGraph } = await import('../src/agents/email/crosslink-graph.ts');
    const g = buildEmailCrossLinkGraph();
    const c = g.compile();
    const gg = c.getGraph();
    const nodes = typeof gg.nodes.keys === 'function'
      ? Array.from(gg.nodes.keys())
      : Object.keys(gg.nodes);
    for (const n of ['load_unlinked_emails', 'link_invites', 'link_transactions', 'link_vector_events', 'persist', 'mark_failed']) {
      assert.ok(nodes.includes(n), `EmailCrossLinkGraph missing node "${n}". Got: ${nodes.join(', ')}`);
    }
  });
  it('runEmailCrossLinkRefresh is exported', async () => {
    const mod = await import('../src/agents/email/crosslink-graph.ts');
    assert.equal(typeof mod.runEmailCrossLinkRefresh, 'function');
  });
});

describe('D27 — Gmail MCP exposes the three γ query tools', () => {
  it('server.ts registers query_event_emails / query_transaction_emails / query_email_context', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts',
      'utf8',
    );
    for (const tool of ['query_event_emails', 'query_transaction_emails', 'query_email_context']) {
      assert.match(src, new RegExp(`registerTool\\(\\s*['"]${tool}['"]`),
        `Gmail MCP must register the ${tool} tool`);
    }
  });
});

describe('D28b — crosslink-graph reads the canonical CalendarEvent shape', () => {
  it('uses event.title (NOT Google\'s "summary") — projection + property access', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/email/crosslink-graph.ts',
      'utf8',
    );
    // Live-test 2026-05-12: assuming `summary` (Google API name) for the
    // canonical field — which is `title` — crashed γ with "Cannot read
    // properties of undefined (reading 'slice')" on the first event in
    // the date window. Pin the right field name.
    assert.doesNotMatch(src, /\bev\.summary\b/,
      'crosslink-graph must NOT read ev.summary — canonical field is `title`');
    assert.doesNotMatch(src, /\bbestEvent\.summary\b/,
      'crosslink-graph must NOT read bestEvent.summary — canonical field is `title`');
    assert.match(src, /title:\s*1/,
      'Mongo projection must include `title: 1` (not `summary: 1`)');
  });
});

describe('D28 — gmail-agent refresh fires EmailCrossLinkGraph', () => {
  it('graph.ts has a cross_link node that calls runEmailCrossLinkRefresh', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/gmail/graph.ts',
      'utf8',
    );
    assert.match(src, /addNode\(\s*['"]cross_link['"]/,
      'gmail-agent refresh graph must have a cross_link node');
    assert.match(src, /runEmailCrossLinkRefresh/,
      'cross_link node must invoke runEmailCrossLinkRefresh');
  });
});
