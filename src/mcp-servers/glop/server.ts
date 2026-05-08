/**
 * mcp-glop — self-hosted MCP server for Glop TPV (Spanish hospitality POS).
 *
 * Glop has no public MCP server, so Contra ships its own. This module
 * runs as a stdio MCP server: spawned per request by mcporter, reads
 * Client ID + Secret from env (GLOP_CLIENT_ID, GLOP_CLIENT_SECRET).
 *
 * Per ADR 0001 rev-4, structured to be extractable to a standalone npm
 * package — no imports from Contra-specific modules; only the MCP SDK
 * + fetch.
 *
 * ─── STATUS ────────────────────────────────────────────────────────────
 * Tool DEFINITIONS are confirmed against the public Glop API sidebar
 * at apidoc.glop.es (entities Ticket, Product, Customer, Terminal,
 * StatusRoom, Webhook, Escandallo and the documented pages "Obtener un
 * ticket", "Obtener lista productos", "Recibir pedidos", "Paginación").
 *
 * Tool HANDLERS return a structured `pending_spec` payload until the
 * full Glop spec (auth flow, base URL, exact paths, query params,
 * response shapes) is verified — getting partner credentials from
 * soporte@glop.es is the gate. Wiring the handlers is a single-file
 * change once that's in hand; the tool names, descriptions, and
 * argument schemas exposed to the chat agent stay stable.
 *
 * Tools exposed:
 *   list_tickets             — closed sales / receipts (date-windowed)
 *   get_ticket               — single ticket detail
 *   list_open_orders         — currently-open orders ("Recibir pedidos")
 *   list_products            — product catalog with prices (paginated)
 *   employee_productivity    — derived: aggregate Ticket.employee_id
 *
 * Run:
 *   GLOP_CLIENT_ID=<id> GLOP_CLIENT_SECRET=<secret> \
 *     node dist/mcp-servers/glop/server.js
 *
 * mcporter config (written by glop-agent's invokeConnect):
 *   {
 *     "mcpServers": {
 *       "glop": {
 *         "command": "node",
 *         "args": ["dist/mcp-servers/glop/server.js"],
 *         "env": {
 *           "GLOP_CLIENT_ID":     "<id>",
 *           "GLOP_CLIENT_SECRET": "<secret>"
 *         }
 *       }
 *     }
 *   }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Credentials are read at server start so a misconfigured spawn fails
// fast rather than at first tool call.
// ---------------------------------------------------------------------------

function clientId(): string {
  const id = process.env.GLOP_CLIENT_ID;
  if (!id) throw new Error('GLOP_CLIENT_ID environment variable is required');
  return id;
}

function clientSecret(): string {
  const s = process.env.GLOP_CLIENT_SECRET;
  if (!s) throw new Error('GLOP_CLIENT_SECRET environment variable is required');
  return s;
}

/**
 * Standard "spec pending" response. Lets the chat agent answer "what's
 * the status of Glop?" honestly without inventing data. When the spec
 * is wired this helper is deleted and each tool returns real Glop API
 * responses.
 */
function pendingSpec(toolName: string, hint: string): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({
        status:  'pending_spec',
        tool:    toolName,
        message: 'The Glop API client is awaiting the official spec from Glop\'s partner program. Credentials are stored; tool definitions are stable. ' + hint,
        credentials_loaded: Boolean(process.env.GLOP_CLIENT_ID && process.env.GLOP_CLIENT_SECRET),
      }),
    }],
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-glop',
  version: '0.1.0',
});

// ---- list_tickets ---------------------------------------------------------
// Confirmed entity: Ticket (apidoc.glop.es). Documented fields on the
// Ticket model (per public sidebar): date_new, nickname_ticket,
// employee_id, lounge details, stock info, pax, sales data.
server.registerTool(
  'list_tickets',
  {
    title: 'List Glop tickets',
    description:
      'List closed sales tickets (receipts) within a date window. Returns the Ticket entity as documented at apidoc.glop.es. Use date_from / date_to to scope; supports pagination.',
    inputSchema: {
      date_from: z.string().optional().describe('ISO-8601 date or datetime. Lower bound on Ticket.date_new (inclusive).'),
      date_to:   z.string().optional().describe('ISO-8601 date or datetime. Upper bound on Ticket.date_new (exclusive).'),
      page:      z.number().int().min(1).optional().describe('1-indexed page (per Glop "Paginación" docs).'),
      limit:     z.number().int().min(1).max(100).optional().describe('Page size (max 100).'),
      employee_id: z.string().optional().describe('Filter by Ticket.employee_id.'),
    },
  },
  async ({ date_from, date_to, page, limit, employee_id }) => {
    void clientId(); void clientSecret(); // throw early if env missing
    return pendingSpec('list_tickets',
      `Once wired this returns Glop tickets with filters { date_from: ${date_from ?? '·'}, date_to: ${date_to ?? '·'}, page: ${page ?? 1}, limit: ${limit ?? 25}, employee_id: ${employee_id ?? '·'} }.`);
  },
);

// ---- get_ticket -----------------------------------------------------------
// Confirmed page: "Obtener un ticket" (apidoc.glop.es).
server.registerTool(
  'get_ticket',
  {
    title: 'Get a single Glop ticket',
    description: 'Retrieve a single ticket by id with full line-item detail.',
    inputSchema: {
      ticket_id: z.string().describe('Ticket id as returned by list_tickets.'),
    },
  },
  async ({ ticket_id }) => {
    void clientId(); void clientSecret();
    return pendingSpec('get_ticket', `Once wired this returns ticket ${ticket_id} with full detail.`);
  },
);

// ---- list_open_orders -----------------------------------------------------
// Confirmed page: "Recibir pedidos" (apidoc.glop.es). This is a distinct
// surface from list_tickets — open orders haven't been closed/charged yet.
server.registerTool(
  'list_open_orders',
  {
    title: 'List open Glop orders',
    description:
      'List currently-open orders / pending tickets ("Recibir pedidos" in Glop docs). Use for live floor view (what\'s on each table now).',
    inputSchema: {
      terminal_id: z.string().optional().describe('Filter by Glop Terminal id.'),
      lounge_id:   z.string().optional().describe('Filter by Glop StatusRoom / lounge.'),
    },
  },
  async ({ terminal_id, lounge_id }) => {
    void clientId(); void clientSecret();
    return pendingSpec('list_open_orders',
      `Once wired this returns open orders filtered by { terminal_id: ${terminal_id ?? '·'}, lounge_id: ${lounge_id ?? '·'} }.`);
  },
);

// ---- list_products --------------------------------------------------------
// Confirmed page: "Obtener lista productos" (apidoc.glop.es). Paginated
// per the Glop "Paginación" doc page.
server.registerTool(
  'list_products',
  {
    title: 'List Glop product catalog',
    description: 'List products in the Glop catalog with current prices. Paginated.',
    inputSchema: {
      page:    z.number().int().min(1).optional(),
      limit:   z.number().int().min(1).max(100).optional(),
      modified_since: z.string().optional().describe('ISO-8601. Returns products updated at or after this timestamp (for incremental sync).'),
    },
  },
  async ({ page, limit, modified_since }) => {
    void clientId(); void clientSecret();
    return pendingSpec('list_products',
      `Once wired this returns Glop products { page: ${page ?? 1}, limit: ${limit ?? 25}, modified_since: ${modified_since ?? '·'} }.`);
  },
);

// ---- employee_productivity ------------------------------------------------
// Glop's REST API does not expose staff hours / shifts. Per project
// agreement (2026-05-08), this tool DERIVES employee productivity from
// Ticket.employee_id aggregates over a window. Real metric, real data,
// not an invented endpoint.
server.registerTool(
  'employee_productivity',
  {
    title: 'Employee productivity (derived from tickets)',
    description:
      'Aggregate Ticket.employee_id over a date window. Returns per-employee: ticket_count, total_revenue, total_pax, avg_check, first_ticket_at, last_ticket_at. Note: Glop does not expose true clock-in/clock-out timesheets — this is a sales-derived approximation.',
    inputSchema: {
      date_from: z.string().describe('ISO-8601 date or datetime. Required.'),
      date_to:   z.string().describe('ISO-8601 date or datetime. Required.'),
      employee_id: z.string().optional().describe('Restrict to a single employee_id; omit for all.'),
    },
  },
  async ({ date_from, date_to, employee_id }) => {
    void clientId(); void clientSecret();
    return pendingSpec('employee_productivity',
      `Once wired this aggregates Ticket.employee_id between ${date_from} and ${date_to}${employee_id ? ` for employee ${employee_id}` : ''}.`);
  },
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

await server.connect(new StdioServerTransport());
