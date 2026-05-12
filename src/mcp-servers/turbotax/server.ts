/**
 * mcp-turbotax — self-hosted MCP server for TurboTax tax-return data.
 *
 * KEY DIFFERENCE FROM mcp-holded
 * Holded has a REST API; the Holded MCP server hits it on every tool
 * call. TurboTax has no public consumer API, so we DON'T fetch live
 * here — the data lives in the per-tenant Mongo `tax_returns`
 * collection, populated by the agentic-login LangGraph at
 * src/agents/turbotax/login-graph.ts. This server is a thin read
 * facade over that collection, scoped by the TENANT_ID env var
 * (mcporter sets it when spawning).
 *
 * Phase 1 (this file): one tool — `list_tax_years` — reads the
 * agentic-login snapshot row and reports which years were discovered
 * + when the snapshot was taken. This proves the connect → scrape →
 * persist → MCP-read chain end to end.
 *
 * Phase 2 (deferred until we have a real DOM snapshot to write
 * selectors against): get_return_summary, get_schedule_detail,
 * get_current_year_status, get_withholding_status.
 *
 * Per ADR 0001 rev-4, structured to be extractable as a standalone
 * package later — no imports from Contra-specific modules; only the
 * MCP SDK + mongodb.
 *
 * Run:
 *   MONGO_URI=… TENANT_ID=<uuid> node dist/mcp-servers/turbotax/server.js
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MongoClient } from 'mongodb';
import { z } from 'zod';

const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra';
const TENANT_ID = process.env.TENANT_ID;
if (!TENANT_ID) {
  console.error('mcp-turbotax: TENANT_ID environment variable is required');
  process.exit(2);
}
const TENANT_DB = `contra_${TENANT_ID.replace(/-/g, '_')}`;

let _client: MongoClient | null = null;
async function db() {
  if (!_client) {
    _client = new MongoClient(MONGO_URI);
    await _client.connect();
  }
  return _client.db(TENANT_DB);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-turbotax',
  version: '0.1.0',
});

// ---- list_tax_years -------------------------------------------------------

server.registerTool(
  'list_tax_years',
  {
    title: 'List discovered TurboTax tax years',
    description:
      'List which tax years the most recent TurboTax agentic-login scrape discovered for this tenant, plus when the scrape happened. Use this first to know what years are available before asking for return detail.',
    inputSchema: {},
  },
  async () => {
    const col = (await db()).collection('tax_returns');
    const snap = await col.findOne(
      { tenantId: TENANT_ID, source: 'turbotax', kind: 'agentic_login_snapshot' },
      { projection: { _id: 0, yearsDiscovered: 1, scrapedAt: 1, postLoginUrl: 1 } },
    );
    if (!snap) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            available: false,
            reason: 'No TurboTax snapshot for this tenant. Connect TurboTax in the wizard to populate.',
          }),
        }],
      };
    }
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          available:        true,
          years:            snap.yearsDiscovered ?? [],
          scrapedAt:        snap.scrapedAt,
          dashboardUrl:     snap.postLoginUrl,
          note:             'Phase 1: only year discovery is implemented. Return summaries, schedules, current-year-in-progress, and withholding tools land in Phase 2 once we have the dashboard DOM mapped.',
        }),
      }],
    };
  },
);

// ---- Phase-2 placeholders -------------------------------------------------
// These tools are advertised but return a clean "not yet implemented"
// payload so the agent surfaces a meaningful answer instead of
// hallucinating numbers. They land as proper readers in Phase 2 once
// the agentic-login graph writes per-year `return_summary` rows.

server.registerTool(
  'get_return_summary',
  {
    title: 'Get TurboTax return summary for a given year',
    description: 'Return summary: AGI, total tax, refund/owed, filing status, dependents. Phase 1 stub.',
    inputSchema: {
      year: z.number().int().min(2010).max(2099).describe('Tax year.'),
    },
  },
  async ({ year }) => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        available: false,
        year,
        reason: 'Phase 2 reader not yet wired. The Phase-1 LangGraph captured year discovery only; per-year detail extraction lands in the next iteration.',
      }),
    }],
  }),
);

server.registerTool(
  'get_schedule_detail',
  {
    title: 'Get a specific schedule for a tax year',
    description: 'Detail rows from Schedule C / D / E / K-1 etc. Phase 1 stub.',
    inputSchema: {
      year:     z.number().int().min(2010).max(2099),
      schedule: z.enum(['C', 'D', 'E', 'SE', 'K-1', 'A', 'B']).describe('IRS schedule letter.'),
    },
  },
  async ({ year, schedule }) => ({
    content: [{
      type: 'text',
      text: JSON.stringify({ available: false, year, schedule, reason: 'Phase 2 stub.' }),
    }],
  }),
);

server.registerTool(
  'get_current_year_status',
  {
    title: 'Get current-year-in-progress estimate',
    description: 'If a return is being prepared now in TurboTax, current AGI / refund-or-owed running total. Phase 1 stub.',
    inputSchema: {},
  },
  async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({ available: false, reason: 'Phase 2 stub.' }),
    }],
  }),
);

server.registerTool(
  'get_withholding_status',
  {
    title: 'Get W-2 withholding YTD + estimated payments paid',
    description: 'Withholding running total + 1040-ES quarterlies paid + projected liability vs payments. Phase 1 stub.',
    inputSchema: {},
  },
  async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({ available: false, reason: 'Phase 2 stub.' }),
    }],
  }),
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
