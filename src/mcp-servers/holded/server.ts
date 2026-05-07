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

server.registerTool(
  'list_invoices',
  {
    title: 'List Holded invoices',
    description: 'List recent sales invoices (documents/invoice). Use `since` for time-windowed pulls.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe('Max results (default 25, max 100).'),
      since: z.number().int().optional().describe('Unix timestamp (seconds). Returns invoices with date >= since.'),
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
    title: 'List Holded purchases',
    description: 'List recent purchase documents / expenses. Use `since` for time-windowed pulls.',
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
    title: 'List Holded contacts',
    description: 'List customers and suppliers.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ limit }) => {
    const data = await holdedGet('/invoicing/v1/contacts', { limit: limit ?? 25 });
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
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
