/**
 * mcp-holded — self-hosted MCP server for Holded (Spanish accounting).
 *
 * Holded has no public MCP server, so Contra ships its own. This module
 * runs as a stdio MCP server: spawned per request by mcporter, reads
 * the API key from environment (HOLDED_API_KEY), exposes tools that map
 * to Holded's REST endpoints.
 *
 * Optional digital-certificate channel: when the user uploads their FNMT-RCM
 * PKCS#12 (.p12) cert, the agent passes it via env vars HOLDED_CERT_PFX_BASE64
 * + HOLDED_CERT_PASSPHRASE. The cert_status tool uses these today; future
 * Verifactu / AEAT / DEHU tools (see project memory: project_cao_holded_cert)
 * will plug in here.
 *
 * Per ADR 0001 rev-4, this is structured to be **extractable to a
 * standalone npm package** in Phase 4 (`mcp-holded` on clawhub) — no
 * imports from Contra-specific modules; only the MCP SDK + fetch + node-forge.
 *
 * Tools exposed:
 *   list_invoices  — recent invoices (income side)
 *   list_purchases — recent purchases / expenses
 *   list_contacts  — customers + suppliers
 *   cert_status    — describe the configured Spanish digital cert (if any)
 *
 * Run:
 *   HOLDED_API_KEY=<key> [HOLDED_CERT_PFX_BASE64=… HOLDED_CERT_PASSPHRASE=…] \
 *     node dist/mcp-servers/holded/server.js
 *
 * mcporter config:
 *   {
 *     "mcpServers": {
 *       "holded": {
 *         "command": "node",
 *         "args": ["dist/mcp-servers/holded/server.js"],
 *         "env": {
 *           "HOLDED_API_KEY":           "<key>",
 *           "HOLDED_CERT_PFX_BASE64":   "<base64 of .p12>",   // optional
 *           "HOLDED_CERT_PASSPHRASE":   "<pfx passphrase>"     // optional
 *         }
 *       }
 *     }
 *   }
 */

import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// node-forge is CJS-only — createRequire keeps interop predictable.
const _require = createRequire(import.meta.url);
const Forge = _require('node-forge') as typeof import('node-forge');

const HOLDED_BASE = process.env.HOLDED_BASE_URL ?? 'https://api.holded.com/api';

function apiKey(): string {
  const k = process.env.HOLDED_API_KEY;
  if (!k) throw new Error('HOLDED_API_KEY environment variable is required');
  return k;
}

async function holdedGet(path: string, params?: Record<string, string | number | undefined>): Promise<unknown> {
  const url = new URL(`${HOLDED_BASE}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, { headers: { accept: 'application/json', key: apiKey() } });
  if (res.status === 401 || res.status === 403) {
    throw new Error('Holded: unauthorized — check API key + scopes');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Holded API ${res.status} on ${path}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-holded',
  version: '0.1.0',
});

// ---- list_invoices --------------------------------------------------------

// ---- list_invoices --------------------------------------------------------
//
// RAW shape (kept for the refresh path which canonicalises into Mongo +
// FalkorDB via projectHoldedDocToCanonical). The chat path no longer
// uses these directly — it reads canonical records via the separate
// `query_transactions` tool below, which is fast (Mongo) and slim by
// design.

server.registerTool(
  'list_invoices',
  {
    title: 'List Holded invoices (raw)',
    description: 'List recent sales invoices (raw Holded shape). Used by the refresh pipeline to canonicalise into the tenant graph. For chat-time queries the agent should prefer `query_transactions`.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe('Max results (default 25, max 100).'),
      since: z.number().int().optional().describe('Unix timestamp (seconds).'),
    },
  },
  async ({ limit, since }) => {
    const data = await holdedGet('/invoicing/v1/documents/invoice', {
      limit: limit ?? 25,
      starttmp: since,
    });
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },
);

// ---- list_purchases -------------------------------------------------------

server.registerTool(
  'list_purchases',
  {
    title: 'List Holded purchases (raw)',
    description: 'List recent purchase documents (raw Holded shape). Refresh-pipeline use; chat path should use `query_transactions`.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional(),
      since: z.number().int().optional().describe('Unix timestamp (seconds).'),
    },
  },
  async ({ limit, since }) => {
    const data = await holdedGet('/invoicing/v1/documents/purchase', {
      limit: limit ?? 25,
      starttmp: since,
    });
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },
);

// ---- list_contacts --------------------------------------------------------

server.registerTool(
  'list_contacts',
  {
    title: 'List Holded contacts (raw)',
    description: 'List customers and suppliers (raw Holded shape). Refresh-pipeline use; chat path should use `query_parties`.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ limit }) => {
    const data = await holdedGet('/invoicing/v1/contacts', { limit: limit ?? 25 });
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },
);

// ---- query_transactions / query_parties — GRAPH-BACKED chat tools ────────
//
// These read from the per-tenant Mongo `transactions` + `parties`
// collections that the refresh pipeline populates via
// persistFinanceTransactions. Canonical, slim by construction, fast.
// This is what the Holded chat agent uses on every chat turn —
// no live Holded API calls, no 30KB JSON dumps into the model.
//
// MongoDB connection is reused from the existing TENANT_ID env (set
// by mcporter when spawning this server). Same pattern as
// mcp-turbotax — proven shape.

import { MongoClient } from 'mongodb';

const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra';
const TENANT_ID = process.env.TENANT_ID;
const TENANT_DB = TENANT_ID ? `contra_${TENANT_ID.replace(/-/g, '_')}` : null;

let _mongoClient: MongoClient | null = null;
async function tenantDb() {
  if (!TENANT_DB) throw new Error('TENANT_ID env var required for query_* tools');
  if (!_mongoClient) {
    _mongoClient = new MongoClient(MONGO_URI);
    await _mongoClient.connect();
  }
  return _mongoClient.db(TENANT_DB);
}

server.registerTool(
  'query_transactions',
  {
    title: 'Query canonical Holded transactions from the tenant graph',
    description:
      // Amounts are stored exactly as Holded returns them — natural
      // currency unit (e.g. 4166.67 means €4,166.67). No cents
      // conversion anywhere in the pipeline (Travis 2026-05-12: "just
      // get from Holded into the database"). The LLM reads the same
      // number the user sees in Holded's UI.
      'Read canonical transactions (invoices and bills) from the tenant\'s graph. Slim shape: { transactionId, type ("invoice"|"bill"), date (ISO), amount (number, natural currency unit — 4166.67 means €4,166.67 in EUR), debit, credit, currency (ISO 4217), partyName, partyType, accountName, reference }. Always prefer this over `list_invoices` / `list_purchases` for chat-time analysis. Filter by `type`, `since` (ISO date), `limit`.',
    inputSchema: {
      type:  z.enum(['invoice', 'bill', 'all']).optional().describe('Filter by transaction type. Default "all".'),
      since: z.string().optional().describe('ISO date (e.g. "2026-01-01"). Returns transactions with date >= since.'),
      limit: z.number().int().min(1).max(500).optional().describe('Max results (default 100).'),
    },
  },
  async ({ type, since, limit }) => {
    const db = await tenantDb();
    const filter: Record<string, unknown> = { source: 'holded' };
    if (type && type !== 'all') filter.type = type;
    if (since) {
      const d = new Date(since);
      if (!Number.isNaN(d.getTime())) filter.date = { $gte: d };
    }
    const rows = await db.collection('transactions')
      .find(filter, {
        projection: {
          _id: 0,
          transactionId: 1, type: 1, date: 1,
          amount: 1, debit: 1, credit: 1, currency: 1,
          partyId: 1, partyName: 1, partyType: 1,
          accountName: 1, reference: 1,
        },
      })
      .sort({ date: -1 })
      .limit(Math.min(limit ?? 100, 500))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_parties',
  {
    title: 'Query canonical Holded parties (customers + suppliers) from the tenant graph',
    description:
      'Read canonical parties from the tenant\'s graph. Slim shape: name, kind ("customer"|"supplier"|"other"), email, lastSeenAt. Filter by `kind`.',
    inputSchema: {
      kind:  z.enum(['customer', 'supplier', 'other', 'all']).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
  },
  async ({ kind, limit }) => {
    const db = await tenantDb();
    const filter: Record<string, unknown> = { source: 'holded' };
    if (kind && kind !== 'all') filter.kind = kind;
    const rows = await db.collection('parties')
      .find(filter, { projection: { _id: 0, partyId: 1, name: 1, kind: 1, email: 1, lastSeenAt: 1 } })
      .sort({ lastSeenAt: -1 })
      .limit(Math.min(limit ?? 100, 500))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

// ---- find_similar_transactions — RAG retrieval ──────────────────────────
//
// Embed the user's natural-language question with voyage-finance-2 (same
// model the IngestionGraph used to embed the corpus) and rank the
// tenant's transactions by cosine similarity. Returns the top-K rows in
// the same slim shape as query_transactions, ordered by relevance.
//
// Travis 2026-05-12 directive: financial RAG MUST use voyage-finance-2
// end-to-end. The IngestionGraph's `validate_embedding_policy` node
// enforces it on the corpus side; this tool reads `embeddingModel` off
// the rows and refuses to mix models on the query side.

const VOYAGE_URL = 'https://api.voyageai.com/v1/embeddings';
const FINANCE_MODEL = 'voyage-finance-2';

async function embedQueryVoyageFinance(text: string): Promise<number[]> {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY env var required for find_similar_transactions');
  const res = await fetch(VOYAGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: FINANCE_MODEL, input: [text], input_type: 'query' }),
  });
  if (!res.ok) throw new Error(`Voyage error ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
  return json.data[0].embedding;
}

function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? -1 : dot / denom;
}

server.registerTool(
  'find_similar_transactions',
  {
    title: 'Semantic search over the tenant\'s Holded transactions (RAG)',
    description:
      'Embed `query` with voyage-finance-2 and return the top-`k` most semantically similar transactions from the tenant graph. Use for questions like "which expenses look like travel?", "anything recurring monthly?", "biggest enterprise consulting clients" — anywhere lexical filters fall short. Returns the same slim shape as `query_transactions` (amount is in the natural currency unit, NOT cents) plus a `score` field (cosine similarity, higher is more relevant).',
    inputSchema: {
      query: z.string().min(1).describe('Natural-language question to search the corpus for.'),
      k:     z.number().int().min(1).max(50).optional().describe('Top-K to return (default 8).'),
      type:  z.enum(['invoice', 'bill', 'all']).optional().describe('Optional pre-filter before scoring.'),
    },
  },
  async ({ query, k, type }) => {
    const db = await tenantDb();
    const filter: Record<string, unknown> = {
      source: 'holded',
      embedding: { $exists: true, $ne: null },
      embeddingModel: FINANCE_MODEL,
    };
    if (type && type !== 'all') filter.type = type;
    const candidates = await db.collection('transactions')
      .find(filter, {
        projection: {
          _id: 0,
          transactionId: 1, type: 1, date: 1,
          amount: 1, debit: 1, credit: 1, currency: 1,
          partyId: 1, partyName: 1, partyType: 1,
          accountName: 1, reference: 1, description: 1,
          embedding: 1,
        },
      })
      .toArray();
    if (candidates.length === 0) {
      return { content: [{ type: 'text', text: JSON.stringify({ rows: [], note: 'no embedded transactions found — has IngestionGraph completed?' }) }] };
    }
    const qvec = await embedQueryVoyageFinance(query);
    const scored = candidates
      .map((c: any) => {
        const { embedding, ...rest } = c;
        return { ...rest, score: cosineSim(qvec, embedding) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(k ?? 8, 50));
    return { content: [{ type: 'text', text: JSON.stringify(scored) }] };
  },
);

// ---- cert_status ----------------------------------------------------------
//
// Describe the digital certificate the agent has been given (if any).
// This is the first cert-using tool; Verifactu / AEAT / DEHU tools will be
// added in a follow-up phase using the same env-var contract.

server.registerTool(
  'cert_status',
  {
    title: 'Describe Holded digital certificate',
    description:
      'Return whether a Spanish digital certificate (PKCS#12) has been ' +
      'configured for this connection, plus its subject, issuer, expiry, ' +
      'and remaining validity in days. Returns hasCert=false when no cert ' +
      'is configured (the user did not upload one — Holded still works for ' +
      'API-key-only operations).',
    inputSchema: {},
  },
  async () => {
    const pfxBase64  = process.env.HOLDED_CERT_PFX_BASE64;
    const passphrase = process.env.HOLDED_CERT_PASSPHRASE;
    if (!pfxBase64 || !passphrase) {
      return { content: [{ type: 'text', text: JSON.stringify({ hasCert: false }) }] };
    }
    try {
      const status = describeCert(pfxBase64, passphrase);
      return { content: [{ type: 'text', text: JSON.stringify({ hasCert: true, ...status }) }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: JSON.stringify({
        hasCert: true,
        error:   `Could not parse configured cert: ${err?.message ?? err}`,
      }) }] };
    }
  },
);

// ---------------------------------------------------------------------------
// Helpers — PKCS#12 parsing (kept in-server so mcp-holded stays extractable)
// ---------------------------------------------------------------------------

function describeCert(pfxBase64: string, passphrase: string): {
  subject:         string;
  subjectNif:      string | null;
  issuer:          string;
  serialNumber:    string;
  validFrom:       string;
  validTo:         string;
  daysUntilExpiry: number;
  isExpired:       boolean;
} {
  const der = Buffer.from(pfxBase64, 'base64').toString('binary');
  const asn1 = Forge.asn1.fromDer(der);
  const p12 = Forge.pkcs12.pkcs12FromAsn1(asn1, passphrase);

  let cert: any = null;
  for (const sc of p12.safeContents) {
    for (const bag of sc.safeBags) {
      if (bag.type === Forge.pki.oids.certBag && bag.cert) {
        const isCa = bag.cert.extensions.some((e: any) => e.name === 'basicConstraints' && e.cA === true);
        if (!cert || !isCa) cert = bag.cert;
      }
    }
  }
  if (!cert) throw new Error('No X.509 certificate in PKCS#12 bundle.');

  const attrToStr = (attrs: any[]) => {
    const m = new Map<string, string>();
    for (const a of attrs) {
      if (typeof a.shortName === 'string' && typeof a.value === 'string') m.set(a.shortName, a.value);
    }
    return ['CN', 'O', 'OU', 'C'].map(k => m.has(k) ? `${k}=${m.get(k)}` : null).filter(Boolean).join(', ');
  };
  const extractNif = (attrs: any[]): string | null => {
    const sn = attrs.find(a => a.type === '2.5.4.5');
    if (typeof sn?.value === 'string') {
      const m = sn.value.replace(/^IDCES-/i, '').match(/[A-Z0-9]{8,9}[A-Z0-9]/);
      if (m) return m[0];
    }
    const cn = attrs.find(a => a.shortName === 'CN');
    if (typeof cn?.value === 'string') {
      const m = cn.value.match(/\b([A-Z]?\d{7,8}[A-Z]|[A-Z]\d{7}[A-Z0-9])\b/i);
      if (m) return m[1].toUpperCase();
    }
    return null;
  };
  const now = Date.now();
  return {
    subject:         attrToStr(cert.subject.attributes),
    subjectNif:      extractNif(cert.subject.attributes),
    issuer:          attrToStr(cert.issuer.attributes),
    serialNumber:    cert.serialNumber,
    validFrom:       cert.validity.notBefore.toISOString(),
    validTo:         cert.validity.notAfter.toISOString(),
    daysUntilExpiry: Math.floor((cert.validity.notAfter.getTime() - now) / (24 * 60 * 60_000)),
    isExpired:       cert.validity.notAfter.getTime() < now,
  };
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Critical: do NOT log to stdout — that would corrupt the MCP wire protocol.
  // stderr only.
  process.stderr.write('[mcp-holded] ready\n');
}

main().catch((err) => {
  process.stderr.write(`[mcp-holded] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
