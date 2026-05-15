/**
 * Email ingest pipeline contract tests (2026-05-15 engineered rebuild).
 *
 * D200 — htmlToText strips tags + decodes entities + preserves block breaks
 * D201 — htmlToText drops <script> and <style> blocks
 * D202 — htmlToText decodes numeric entities (&#8217; etc.)
 * D203 — parseAttachment dispatches text/plain to text parser
 * D204 — parseAttachment dispatches text/html through HTML strip
 * D205 — parseAttachment routes application/pdf to PDF parser
 * D206 — parseAttachment routes text/calendar to ICS parser
 * D207 — parseAttachment returns unsupported for image/png
 * D208 — parseIcsAttachment extracts SUMMARY/DTSTART/DTEND
 * D209 — parseIcsAttachment normalises 20260521T150000Z → ISO
 * D210 — parseIcsAttachment handles all-day DTSTART (date-only)
 * D211 — parseIcsAttachment decodes \\n / \\, escape sequences
 * D212 — composeAttachmentsText separates attachments with header lines
 * D213 — composeEmailEmbeddingText includes subject + body + attachments text
 * D214 — composeEmailEmbeddingText caps at EMBED_TEXT_MAX_CHARS
 * D215 — Gmail MCP get_message returns bodyHtml + attachments[]
 * D216 — Gmail MCP get_attachment tool is registered
 * D217 — Refresh graph wires fetch_bodies + fetch_and_parse_attachments + embed
 * D218 — persist-emails writes embedding to FalkorDB :Email node
 * D219 — persist-emails writes hasAttachments + attachmentCount to :Email node
 * D220 — intent extractor raises body cap to 16000 chars
 * D221 — intent extractor includes attachmentsText in the prompt
 * D222 — intent extractor verbatim validator checks attachment text too
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ── D200/D201/D202 — htmlToText ──────────────────────────────────────────
describe('D200 — htmlToText strips tags and decodes entities', () => {
  it('renders <p>Hello &amp; goodbye</p> as "Hello & goodbye"', async () => {
    const { htmlToText } = await import('../src/core/email/html-to-text.ts');
    assert.equal(htmlToText('<p>Hello &amp; goodbye</p>'), 'Hello & goodbye');
  });
  it('preserves block-level breaks at </p>', async () => {
    const { htmlToText } = await import('../src/core/email/html-to-text.ts');
    assert.equal(htmlToText('<p>One</p><p>Two</p>'), 'One\nTwo');
  });
});

describe('D201 — htmlToText drops <script> and <style>', () => {
  it('drops <script> body wholesale', async () => {
    const { htmlToText } = await import('../src/core/email/html-to-text.ts');
    assert.equal(htmlToText('Hi<script>alert(1)</script> there'), 'Hi there');
  });
  it('drops <style> body wholesale', async () => {
    const { htmlToText } = await import('../src/core/email/html-to-text.ts');
    assert.equal(htmlToText('<style>p { color: red; }</style>Body'), 'Body');
  });
});

describe('D202 — htmlToText decodes numeric entities', () => {
  it('renders &#8217; as a real curly apostrophe', async () => {
    const { htmlToText } = await import('../src/core/email/html-to-text.ts');
    assert.equal(htmlToText("It&#8217;s ready"), "It’s ready");
  });
});

// ── D203..D207 — parseAttachment dispatch ────────────────────────────────
describe('D203 — text/plain dispatches to text parser', () => {
  it('returns extracted=text with parseStatus=extracted', async () => {
    const { parseAttachment } = await import('../src/core/email/attachment-parsers/dispatch.ts');
    const out = await parseAttachment({
      attachmentId: 'a1', filename: 'note.txt', mimeType: 'text/plain',
      bytes: Buffer.from('hello world', 'utf-8'),
    });
    assert.equal(out.parseStatus, 'extracted');
    assert.equal(out.extractedText, 'hello world');
  });
});

describe('D204 — text/html dispatches through HTML strip', () => {
  it('extractedText has no tags', async () => {
    const { parseAttachment } = await import('../src/core/email/attachment-parsers/dispatch.ts');
    const out = await parseAttachment({
      attachmentId: 'a2', filename: 'note.html', mimeType: 'text/html',
      bytes: Buffer.from('<p>Hello <b>world</b></p>', 'utf-8'),
    });
    assert.equal(out.parseStatus, 'extracted');
    assert.match(out.extractedText, /^Hello\s+world$/);
  });
});

describe('D205 — application/pdf routes to PDF parser', () => {
  it('reaches the PDF parser (parseStatus is extracted OR parse_error, not unsupported)', async () => {
    const { parseAttachment } = await import('../src/core/email/attachment-parsers/dispatch.ts');
    // We don't have a real PDF in this test — a tiny bogus byte
    // sequence will fail inside pdf-parse, which is fine: the
    // dispatcher routed to PDF (not unsupported).
    const out = await parseAttachment({
      attachmentId: 'a3', filename: 'doc.pdf', mimeType: 'application/pdf',
      bytes: Buffer.from('not a real pdf'),
    });
    assert.notEqual(out.parseStatus, 'unsupported',
      'PDF MIME must route to the PDF parser even when the bytes are malformed');
  });
});

describe('D206 — text/calendar routes to ICS parser', () => {
  it('extracts SUMMARY from a minimal VEVENT', async () => {
    const { parseAttachment } = await import('../src/core/email/attachment-parsers/dispatch.ts');
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:test-1',
      'SUMMARY:BAYER quarterly review',
      'DTSTART:20260521T150000Z',
      'DTEND:20260521T160000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = await parseAttachment({
      attachmentId: 'a4', filename: 'invite.ics', mimeType: 'text/calendar',
      bytes: Buffer.from(ics, 'utf-8'),
    });
    assert.equal(out.parseStatus, 'extracted');
    assert.match(out.extractedText, /BAYER quarterly review/);
  });
});

describe('D207 — image/png returns unsupported', () => {
  it('parseStatus=unsupported, extractedText=""', async () => {
    const { parseAttachment } = await import('../src/core/email/attachment-parsers/dispatch.ts');
    const out = await parseAttachment({
      attachmentId: 'a5', filename: 'photo.png', mimeType: 'image/png',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    assert.equal(out.parseStatus, 'unsupported');
    assert.equal(out.extractedText, '');
  });
});

// ── D208..D211 — ICS parsing detail ──────────────────────────────────────
describe('D208 — parseIcsAttachment extracts SUMMARY + DTSTART + DTEND', () => {
  it('extractedText contains Starts: and Ends: lines', async () => {
    const { parseIcsAttachment } = await import('../src/core/email/attachment-parsers/ics.ts');
    const ics = 'BEGIN:VEVENT\r\nSUMMARY:Review\r\nDTSTART:20260521T150000Z\r\nDTEND:20260521T160000Z\r\nEND:VEVENT\r\n';
    const out = await parseIcsAttachment({
      attachmentId: 'i1', filename: 'invite.ics', mimeType: 'text/calendar',
      bytes: Buffer.from(ics, 'utf-8'),
    });
    assert.match(out.extractedText, /Starts:\s+2026-05-21T15:00:00Z/);
    assert.match(out.extractedText, /Ends:\s+2026-05-21T16:00:00Z/);
  });
});

describe('D209 — ICS normalises 20260521T150000Z to ISO', () => {
  it('compact ICS datetime → 2026-05-21T15:00:00Z', async () => {
    const { parseIcsAttachment } = await import('../src/core/email/attachment-parsers/ics.ts');
    const ics = 'BEGIN:VEVENT\r\nSUMMARY:t\r\nDTSTART:20260521T150000Z\r\nEND:VEVENT\r\n';
    const out = await parseIcsAttachment({
      attachmentId: 'i2', filename: 'i.ics', mimeType: 'text/calendar',
      bytes: Buffer.from(ics, 'utf-8'),
    });
    assert.match(out.extractedText, /2026-05-21T15:00:00Z/);
  });
});

describe('D210 — ICS handles all-day DTSTART (date-only)', () => {
  it('20260521 → 2026-05-21', async () => {
    const { parseIcsAttachment } = await import('../src/core/email/attachment-parsers/ics.ts');
    const ics = 'BEGIN:VEVENT\r\nSUMMARY:t\r\nDTSTART:20260521\r\nEND:VEVENT\r\n';
    const out = await parseIcsAttachment({
      attachmentId: 'i3', filename: 'i.ics', mimeType: 'text/calendar',
      bytes: Buffer.from(ics, 'utf-8'),
    });
    assert.match(out.extractedText, /Starts:\s+2026-05-21\b/);
  });
});

describe('D211 — ICS decodes \\n and \\, escapes', () => {
  it('DESCRIPTION:Line1\\nLine2 → Line1<newline>Line2', async () => {
    const { parseIcsAttachment } = await import('../src/core/email/attachment-parsers/ics.ts');
    const ics = 'BEGIN:VEVENT\r\nSUMMARY:t\r\nDTSTART:20260521T100000Z\r\nDESCRIPTION:Line1\\nLine2\r\nEND:VEVENT\r\n';
    const out = await parseIcsAttachment({
      attachmentId: 'i4', filename: 'i.ics', mimeType: 'text/calendar',
      bytes: Buffer.from(ics, 'utf-8'),
    });
    assert.match(out.extractedText, /Line1\nLine2/);
  });
});

// ── D212 — composeAttachmentsText ────────────────────────────────────────
describe('D212 — composeAttachmentsText separates with header lines', () => {
  it('two attachments → two "--- Attachment:" headers', async () => {
    const { composeAttachmentsText } = await import('../src/core/email/attachment-parsers/dispatch.ts');
    const text = composeAttachmentsText([
      { attachmentId: 'a', filename: 'one.txt', mimeType: 'text/plain', sizeBytes: 3, extractedText: 'one', parseStatus: 'extracted', parseError: null },
      { attachmentId: 'b', filename: 'two.txt', mimeType: 'text/plain', sizeBytes: 3, extractedText: 'two', parseStatus: 'extracted', parseError: null },
    ]);
    const headerCount = (text.match(/--- Attachment:/g) ?? []).length;
    assert.equal(headerCount, 2);
    assert.match(text, /one\.txt/);
    assert.match(text, /two\.txt/);
  });
});

// ── D213/D214 — embed-text composer ──────────────────────────────────────
describe('D213 — composeEmailEmbeddingText combines subject + body + attachments', () => {
  it('output contains all three sections', async () => {
    const { composeEmailEmbeddingText } = await import('../src/core/email/embed-email.ts');
    const out = composeEmailEmbeddingText({
      subject:         'Q4 review',
      fromAddress:     'alice@example.com',
      fromName:        'Alice',
      bodyText:        'Body content here.',
      attachmentsText: '--- Attachment: invite.ics ---\nSummary: Q4 review',
    });
    assert.match(out, /Subject: Q4 review/);
    assert.match(out, /Body content here/);
    assert.match(out, /Summary: Q4 review/);
  });
});

describe('D214 — composeEmailEmbeddingText caps at EMBED_TEXT_MAX_CHARS', () => {
  it('truncates a 50000-char body to ≤ EMBED_TEXT_MAX_CHARS', async () => {
    const { composeEmailEmbeddingText, EMBED_TEXT_MAX_CHARS } = await import('../src/core/email/embed-email.ts');
    const huge = 'x'.repeat(50000);
    const out = composeEmailEmbeddingText({
      subject: 's', fromAddress: 'a@b.c', fromName: null, bodyText: huge, attachmentsText: '',
    });
    assert.ok(out.length <= EMBED_TEXT_MAX_CHARS, `output ${out.length} > cap ${EMBED_TEXT_MAX_CHARS}`);
  });
});

// ── D215/D216 — Gmail MCP server surface ─────────────────────────────────
describe('D215 — Gmail MCP get_message returns bodyHtml + attachments[]', () => {
  it('source includes bodyHtml + attachments in out object', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts', 'utf8');
    assert.match(src, /bodyHtml:\s*html/);
    assert.match(src, /attachments,\s*\/\/ \[\{ attachmentId/);
  });
});

describe('D216 — Gmail MCP registers get_attachment tool', () => {
  it("server.registerTool('get_attachment', …)", () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts', 'utf8');
    assert.match(src, /server\.registerTool\(\s*['"]get_attachment['"]/);
  });
});

// ── D217 — Refresh graph wires the new nodes ─────────────────────────────
describe('D217 — Refresh graph wires fetch_bodies + fetch_and_parse_attachments + embed', () => {
  it('all three node names appear in graph.ts', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/gmail/graph.ts', 'utf8');
    for (const node of ['fetch_bodies', 'fetch_and_parse_attachments', 'canonicalize', 'embed', 'persist']) {
      assert.match(src, new RegExp(`addNode\\(['"]${node}['"]`),
        `refresh graph must addNode('${node}')`);
    }
    assert.match(src, /addEdge\(['"]fetch_bodies['"], ['"]fetch_and_parse_attachments['"]\)/);
    assert.match(src, /addEdge\(['"]canonicalize['"], ['"]embed['"]\)/);
    assert.match(src, /addEdge\(['"]embed['"], ['"]persist['"]\)/);
  });
});

// ── D218/D219 — FalkorDB :Email node persistence ─────────────────────────
describe('D218 — persist-emails writes embedding to :Email node', () => {
  it('SET clause includes msg.embedding = e.embedding', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/core/canonical/persist-emails.ts', 'utf8');
    assert.match(src, /msg\.embedding\s*=\s*e\.embedding/);
  });
});

describe('D219 — persist-emails writes hasAttachments + attachmentCount to :Email node', () => {
  it('SET clause includes both fields', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/core/canonical/persist-emails.ts', 'utf8');
    assert.match(src, /msg\.hasAttachments\s*=\s*e\.hasAttachments/);
    assert.match(src, /msg\.attachmentCount\s*=\s*e\.attachmentCount/);
  });
});

// ── D220/D221/D222 — Intent extractor ────────────────────────────────────
describe('D220 — intent extractor body cap raised to 16000', () => {
  it('exports MAX_INPUT_BODY_CHARS = 16000', async () => {
    const { MAX_INPUT_BODY_CHARS } = await import('../src/agents/email/intent-extract.ts');
    assert.equal(MAX_INPUT_BODY_CHARS, 16000);
  });
});

describe('D221 — intent extractor includes attachmentsText in the prompt', () => {
  it('source references m.attachmentsText', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/email/intent-extract.ts', 'utf8');
    assert.match(src, /m\.attachmentsText/);
  });
});

describe('D222 — verbatim validator checks attachment text too', () => {
  it('corpus = body + attachmentsText (source grep)', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/email/intent-extract.ts', 'utf8');
    // Validator was rewritten to concatenate body + attachments. Pin
    // that the concatenation lives in the validator path.
    assert.match(src, /m\.bodyText\s*\?\?\s*''\s*\}\\?n\$\{m\.attachmentsText\s*\?\?\s*''\}/);
  });
});

// ── D223 — body picker: html-stripped wins when text/plain is a stub ──
describe('D223 — Gmail body picker uses longer of plain vs html-stripped', () => {
  it('22-char text/plain stub + 5000-char HTML → bodyText derived from HTML', async () => {
    // Travis 2026-05-15 — the ASB Barcelona breaking-point. Newsletter
    // senders ship a tiny text/plain stub ("View in browser") alongside
    // a huge HTML body that carries the actual content. The pipeline
    // previously read the 22-char stub and dropped the HTML. This
    // assertion pins the longer-of-both picker in the MCP server
    // source.
    const src = readFileSync('/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts', 'utf8');
    // The picker must compare lengths, not simply check "empty plain".
    // Pin both the comparison operator and the threshold constant.
    assert.match(src, /htmlText\.length\s*>\s*plainText\.length\s*\*\s*1\.2/,
      'decodeBodyParts must pick htmlText when it is meaningfully longer than plainText');
  });

  it('canonicalizer re-applies the same rule via htmlToText', () => {
    // Defence-in-depth in the graph node — even if the MCP server's
    // pick is wrong, the canonicalizer's second-pass htmlToText must
    // win when it produces meaningfully more content.
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/gmail/graph.ts', 'utf8');
    assert.match(src, /canonicalHtmlText\.length\s*>\s*mcpBodyText\.length\s*\*\s*1\.2/);
  });

  it('htmlToText against an ASB-style HTML body extracts "International Day"', async () => {
    // Functional check — given a realistic HTML chunk like the one
    // from the ASB Lantern, htmlToText must produce a string that
    // contains "International Day" so the intent extractor can find it.
    const { htmlToText } = await import('../src/core/email/html-to-text.ts');
    const asbStyle = `<table><tr><td style="font-weight:bold;font-family:'Poppins';">ASB International Day | May 16</td></tr><tr><td>ASB families are invited to join us at our annual International Day this Saturday.</td></tr></table>`;
    const text = htmlToText(asbStyle);
    assert.match(text, /International Day \| May 16/);
    assert.match(text, /Saturday/);
  });
});
