/**
 * mcp-toast — self-hosted MCP server for Toast POS.
 *
 * Wraps Toast's REST API behind MCP. Stdio transport, spawned per-call by
 * mcporter; receives credentials via env:
 *   TOAST_CLIENT_ID, TOAST_CLIENT_SECRET, TOAST_RESTAURANT_GUID
 *
 * Toast uses an OAuth-style client-credentials grant: clientId+clientSecret
 * exchange for an access_token (1h TTL). The server caches this token
 * in-memory and refreshes when expired. Per-tenant isolation is enforced
 * by Contra before spawn (each tenant has their own clientId/secret).
 *
 * Tools:
 *   list_orders    — orders for a date range, with line items embedded
 *   list_locations — restaurants for the configured client
 *   business_date  — current business date for the restaurant (Toast's
 *                    business-day rollover semantics; see project memory)
 *
 * Run:
 *   TOAST_CLIENT_ID=… TOAST_CLIENT_SECRET=… TOAST_RESTAURANT_GUID=… \
 *     node dist/mcp-servers/toast/server.js
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const TOAST_BASE = process.env.TOAST_BASE_URL ?? 'https://ws-api.toasttab.com';

function clientId():       string { return required('TOAST_CLIENT_ID'); }
function clientSecret():   string { return required('TOAST_CLIENT_SECRET'); }
function restaurantGuid(): string { return required('TOAST_RESTAURANT_GUID'); }

function required(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`${key} environment variable is required`);
  return v;
}

// ---------------------------------------------------------------------------
// Token cache — refresh ~5min before expiry
// ---------------------------------------------------------------------------

let _tokenCache: { token: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  if (_tokenCache && _tokenCache.expiresAt - 5 * 60_000 > Date.now()) {
    return _tokenCache.token;
  }
  const res = await fetch(`${TOAST_BASE}/authentication/v1/authentication/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId:       clientId(),
      clientSecret:   clientSecret(),
      userAccessType: 'TOAST_MACHINE_CLIENT',
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Toast auth failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const data = await res.json() as any;
  // Toast's response shape: { token: { accessToken, expiresIn, ... } }
  const token: string | undefined = data?.token?.accessToken ?? data?.accessToken;
  const expiresIn: number = Number(data?.token?.expiresIn ?? data?.expiresIn ?? 3600);
  if (!token) throw new Error('Toast auth: no access token in response');
  _tokenCache = { token, expiresAt: Date.now() + expiresIn * 1000 };
  return token;
}

async function toastGet(path: string): Promise<any> {
  const token = await getAccessToken();
  const res = await fetch(`${TOAST_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Toast-Restaurant-External-ID': restaurantGuid(),
      accept: 'application/json',
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Toast: unauthorized (${res.status}) — check client id/secret/restaurant guid`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Toast API ${res.status} on ${path}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-toast',
  version: '0.1.0',
});

// ---- list_orders ----------------------------------------------------------

server.registerTool(
  'list_orders',
  {
    title: 'List Toast orders',
    description:
      'List orders for a date range. Toast\'s `businessDate` is a YYYYMMDD ' +
      'integer reflecting the operating day (rolled over per location cutoff, ' +
      'e.g. 4am — late-night orders go to the next business day). Pass a date ' +
      'range as YYYYMMDD ints OR an ISO start/end pair.',
    inputSchema: {
      startDate:        z.number().int().optional().describe('YYYYMMDD start (Toast business date).'),
      endDate:          z.number().int().optional().describe('YYYYMMDD end.'),
      startBusinessDay: z.string().optional().describe('Alternative: ISO date YYYY-MM-DD.'),
      limit:            z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ startDate, endDate, startBusinessDay, limit }) => {
    const params = new URLSearchParams();
    if (startDate)        params.set('startDate', String(startDate));
    if (endDate)          params.set('endDate',   String(endDate));
    if (startBusinessDay) params.set('businessDate', startBusinessDay.replace(/-/g, ''));
    if (limit)            params.set('pageSize', String(limit));
    if (!params.has('startDate') && !params.has('businessDate')) {
      // Default: today's business date in YYYYMMDD form (server time).
      const today = new Date();
      const ymd = today.getUTCFullYear() * 10000 + (today.getUTCMonth() + 1) * 100 + today.getUTCDate();
      params.set('businessDate', String(ymd));
    }
    const data = await toastGet(`/orders/v2/orders?${params.toString()}`);
    // Toast returns an array directly OR { orders: [...] } depending on endpoint
    const orders = Array.isArray(data) ? data : Array.isArray(data?.orders) ? data.orders : [];
    return { content: [{ type: 'text', text: JSON.stringify(orders) }] };
  },
);

// ---- list_locations -------------------------------------------------------

server.registerTool(
  'list_locations',
  {
    title: 'List Toast restaurants',
    description: 'List restaurants accessible with the configured Toast client credentials.',
    inputSchema: {},
  },
  async () => {
    // Note: Toast's `/restaurants/v1/restaurants` returns the configured restaurant.
    const data = await toastGet('/restaurants/v1/restaurants');
    const list = Array.isArray(data) ? data : [data];
    return { content: [{ type: 'text', text: JSON.stringify(list) }] };
  },
);

// ---- business_date --------------------------------------------------------

server.registerTool(
  'business_date',
  {
    title: 'Get Toast current business date',
    description: 'Return the restaurant\'s current business date (YYYYMMDD int + ISO).',
    inputSchema: {},
  },
  async () => {
    // Toast doesn't expose a "current business date" endpoint; we approximate
    // from server clock + the restaurant's reported time-zone (when available).
    // The legacy connector handles this same way; full refinement comes when
    // we model per-location cutoffs explicitly.
    const now = new Date();
    const ymd = now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
    return { content: [{ type: 'text', text: JSON.stringify({
      businessDate: ymd,
      iso:          now.toISOString().slice(0, 10),
      note:         'Approximation; per-location cutoff TBD (see project memory: Toast businessDate semantics).',
    }) }] };
  },
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[mcp-toast] ready\n');
}

main().catch((err) => {
  process.stderr.write(`[mcp-toast] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
