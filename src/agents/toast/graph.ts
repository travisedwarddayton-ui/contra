/**
 * toast-agent — Toast POS integration agent (Phase 3c).
 *
 * Apikey-shaped (clientId / clientSecret / restaurantGuid). Mirror of
 * holded-agent's structural pattern with Toast's POS-specific projection
 * to canonical/pos.ts shapes.
 *
 * Subgraphs:
 *   connect              — register mcp-toast stdio with the three creds
 *   refresh              — pull recent orders, project to CanonicalOrder/
 *                          OrderItem/Location, persist via persistPosOrders
 *   summarize_revenue    — callable subgraph for cashflow + future agents
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  callToolForTenant,
  listToolsForTenant,
  upsertTenantMcpServer,
  removeTenantMcpServer,
} from '../../core/agents/mcp.js';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import { persistPosOrders } from '../../core/canonical/persist-pos.js';
import type {
  CanonicalOrder,
  CanonicalOrderItem,
  CanonicalLocation,
  DiningOption,
  OrderSource,
} from '../../core/canonical/pos.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const TOAST_AGENT_ID        = makeAgentId('toast-agent');
export const TOAST_MCP_SERVER_NAME = 'toast';

function toastMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.TOAST_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.TOAST_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/toast/server.js')] };
}

// ===========================================================================
// CONNECT
// ===========================================================================

export interface ToastConnectInput {
  tenantId:       TenantId;
  clientId:       string;
  clientSecret:   string;
  restaurantGuid: string;
}

const ConnectState = Annotation.Root({
  tenantId:       Annotation<TenantId>,
  clientId:       Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  clientSecret:   Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  restaurantGuid: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  result:         Annotation<{
    status:  'connected' | 'error';
    tools?:  Array<{ name: string; description?: string }>;
    message?: string;
  } | null>({ default: () => null, reducer: (_, v) => v }),
});

const connectGraphBuilder = new StateGraph(ConnectState)
  .addNode('register-server', async (state) => {
    if (!state.clientId || !state.clientSecret || !state.restaurantGuid) {
      return { result: { status: 'error' as const, message: 'Missing required Toast credentials.' } };
    }
    const cmd = toastMcpStdioCommand();
    await upsertTenantMcpServer(state.tenantId, TOAST_MCP_SERVER_NAME, {
      command: cmd.command,
      args:    cmd.args,
      transport: 'stdio',
      env: {
        TOAST_CLIENT_ID:        state.clientId,
        TOAST_CLIENT_SECRET:    state.clientSecret,
        TOAST_RESTAURANT_GUID:  state.restaurantGuid,
      },
    });
    return {};
  })
  .addNode('verify', async (state) => {
    if (state.result?.status === 'error') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, TOAST_MCP_SERVER_NAME);
      return {
        result: {
          status: 'connected' as const,
          tools: tools.map(t => ({ name: t.name, description: t.description })),
        },
      };
    } catch (err: any) {
      return {
        result: {
          status: 'error' as const,
          message: `Toast probe failed: ${err?.message ?? err}`,
        },
      };
    }
  })
  .addEdge(START, 'register-server')
  .addEdge('register-server', 'verify')
  .addEdge('verify', END);

export async function invokeConnect(
  tenantId: TenantId,
  creds:    { clientId: string; clientSecret: string; restaurantGuid: string },
): Promise<{ status: 'connected' | 'error'; tools?: Array<{ name: string; description?: string }>; message?: string }> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: TOAST_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, ...creds },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}

// ===========================================================================
// SUMMARIZE REVENUE — callable subgraph for cashflow + others
// ===========================================================================

const SummarizeRevenueState = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  windowDays:  Annotation<number>({ default: () => 7, reducer: (_, v) => v }),
  rawOrders:   Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  rawLocs:     Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  orders:      Annotation<CanonicalOrder[]>({ default: () => [], reducer: (_, v) => v }),
  items:       Annotation<CanonicalOrderItem[]>({ default: () => [], reducer: (_, v) => v }),
  locations:   Annotation<CanonicalLocation[]>({ default: () => [], reducer: (_, v) => v }),
  summary:     Annotation<{
    grossCents:    number;
    netCents:      number;
    tipCents:      number;
    orderCount:    number;
    itemCount:     number;
  } | null>({ default: () => null, reducer: (_, v) => v }),
  needsReauth: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const summarizeRevenueBuilder = new StateGraph(SummarizeRevenueState)
  .addNode('fetch', async (state) => {
    try {
      // Pull today's orders + the restaurant list (one-shot per refresh).
      const [ordersRaw, locsRaw] = await Promise.all([
        callToolForTenant(state.tenantId, TOAST_MCP_SERVER_NAME, 'list_orders', { limit: 100 }),
        callToolForTenant(state.tenantId, TOAST_MCP_SERVER_NAME, 'list_locations', {}),
      ]);
      return {
        rawOrders: extractJsonArray(ordersRaw),
        rawLocs:   extractJsonArray(locsRaw),
      };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  .addNode('canonicalize', async (state) => {
    const locations = state.rawLocs.map(transformLocation).filter((l): l is CanonicalLocation => l !== null);
    const orders:    CanonicalOrder[]     = [];
    const items:     CanonicalOrderItem[] = [];
    for (const raw of state.rawOrders) {
      const projected = transformOrder(raw);
      if (!projected) continue;
      orders.push(projected.order);
      items.push(...projected.items);
    }
    return { orders, items, locations };
  })
  .addNode('persist', async (state) => {
    if (state.orders.length === 0 && state.locations.length === 0) return {};
    const r = await persistPosOrders({
      tenantId:  state.tenantId,
      orders:    state.orders,
      items:     state.items,
      locations: state.locations,
    });
    console.log(`[toast-agent] persisted: ${r.ordersWritten} orders, ${r.itemsWritten} items, ${r.locationsWritten} locations, ${r.edgesWritten} edges`);
    return {};
  })
  .addNode('aggregate', async (state) => {
    let gross = 0, net = 0, tip = 0, itemCount = 0;
    for (const o of state.orders) {
      if (o.voided) continue;
      gross     += o.totalAmount;
      net       += o.netRevenue;
      tip       += o.tipAmount;
      itemCount += o.itemCount;
    }
    return {
      summary: {
        grossCents:  Math.round(gross * 100),
        netCents:    Math.round(net   * 100),
        tipCents:    Math.round(tip   * 100),
        orderCount:  state.orders.length,
        itemCount,
      },
    };
  })
  .addEdge(START, 'fetch')
  .addConditionalEdges('fetch', (s) => (s.needsReauth ? END : 'canonicalize'))
  .addEdge('canonicalize', 'persist')
  .addEdge('persist', 'aggregate')
  .addEdge('aggregate', END);

export async function invokeSummarizeRevenue(
  tenantId:   TenantId,
  windowDays: number = 7,
): Promise<{
  summary:   { grossCents: number; netCents: number; tipCents: number; orderCount: number; itemCount: number } | null;
  orders:    CanonicalOrder[];
  needsReauth: boolean;
}> {
  const compiled = await compileFor(tenantId, summarizeRevenueBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: TOAST_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, windowDays },
  });
  const final = result as { summary: any; orders: CanonicalOrder[]; needsReauth: boolean };
  return {
    summary:     final.summary     ?? null,
    orders:      final.orders      ?? [],
    needsReauth: final.needsReauth ?? false,
  };
}

// ===========================================================================
// REFRESH — scheduled sync
// ===========================================================================

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const r = await invokeSummarizeRevenue(tenantId, 1);
  if (r.needsReauth) {
    console.warn(`[toast-agent] refresh: needs reauth for tenant ${tenantId}`);
  }
  return { count: r.orders.length, needsReauth: r.needsReauth };
}

// ===========================================================================
// DISCONNECT
// ===========================================================================

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, TOAST_MCP_SERVER_NAME);
  console.log(`[toast-agent] disconnected for tenant ${tenantId}`);
}

// ---------------------------------------------------------------------------
// Helpers — Toast → CanonicalOrder/OrderItem/Location
// ---------------------------------------------------------------------------

function extractJsonArray(result: any): any[] {
  if (!result) return [];
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text);
          if (Array.isArray(parsed)) return parsed;
        } catch {/* ignore */}
      }
    }
  }
  if (Array.isArray(result)) return result;
  return [];
}

function transformLocation(raw: any): CanonicalLocation | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.guid ?? raw.restaurantGuid ?? '');
  if (!id) return null;
  return {
    locationId:        id,
    source:            'toast',
    name:              String(raw.general?.name ?? raw.name ?? 'Unknown'),
    address:           raw.location?.address1 ?? null,
    city:              raw.location?.city ?? null,
    state:             raw.location?.stateCode ?? null,
    postalCode:        raw.location?.zipCode ?? null,
    country:           raw.location?.country ?? null,
    timezone:          raw.general?.timeZone ?? null,
    phone:             raw.location?.phone ?? null,
    firstBusinessDate: raw.general?.firstBusinessDate ?? null,
    isActive:          raw.general?.archived !== true,
  };
}

function normaliseDiningOption(raw: string): DiningOption {
  const s = (raw ?? '').toLowerCase();
  if (s.includes('dine'))    return 'dine-in';
  if (s.includes('take'))    return 'takeout';
  if (s.includes('deliver')) return 'delivery';
  if (s.includes('drive'))   return 'drive-thru';
  if (s.includes('online'))  return 'online';
  return 'other';
}

function normaliseOrderSource(raw: string): OrderSource {
  const s = (raw ?? '').toLowerCase();
  if (s.includes('online') || s.includes('web')) return 'online';
  if (s.includes('third') || s.includes('doordash') || s.includes('ubereats') || s.includes('grubhub')) return 'third-party';
  if (s.includes('kiosk')) return 'kiosk';
  return 'in-store';
}

function transformOrder(raw: any): { order: CanonicalOrder; items: CanonicalOrderItem[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const orderId    = String(raw.guid ?? '');
  const locationId = String(raw.restaurantGuid ?? raw.locationGuid ?? '');
  if (!orderId) return null;

  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  // Toast's totals live on checks; we sum across (a single order can have multiple checks)
  let totalAmount = 0, taxAmount = 0, tipAmount = 0, discountAmount = 0;
  let itemCount = 0, guestCount = Number(raw.numberOfGuests ?? 0);
  const paymentTypes: string[] = [];
  const items: CanonicalOrderItem[] = [];

  for (const check of checks) {
    totalAmount    += Number(check.totalAmount   ?? 0);
    taxAmount      += Number(check.taxAmount     ?? 0);
    tipAmount      += Number(check.tipAmount     ?? 0);
    discountAmount += Number(check.appliedDiscountAmount ?? 0);
    if (Array.isArray(check.payments)) {
      for (const p of check.payments) {
        const t = String(p.type ?? '').toUpperCase();
        if (t && !paymentTypes.includes(t)) paymentTypes.push(t);
      }
    }
    if (Array.isArray(check.selections)) {
      for (const sel of check.selections) {
        if (!sel || typeof sel !== 'object') continue;
        const name = String(sel.displayName ?? sel.itemName ?? sel.name ?? 'Unknown');
        const itemId = `${orderId}:${name}`;
        const qty    = Number(sel.quantity    ?? 1);
        const unit   = Number(sel.unitPrice   ?? sel.preDiscountPrice ?? 0);
        const total  = Number(sel.preDiscountPrice ?? unit * qty);
        items.push({
          itemId,
          orderId,
          locationId,
          source:     'toast',
          name,
          category:   sel.salesCategory?.name ?? null,
          menuName:   sel.menu?.name ?? null,
          quantity:   qty,
          unitPrice:  unit,
          totalPrice: total,
          modifiers:  Array.isArray(sel.modifiers)
            ? sel.modifiers.map((m: any) => String(m.displayName ?? m.name ?? '')).filter(Boolean)
            : [],
          voided:     Boolean(sel.voided),
        });
        itemCount += qty;
      }
    }
  }

  const businessDate = Number(raw.businessDate ?? 0);
  const order: CanonicalOrder = {
    orderId,
    locationId,
    source:         'toast',
    openedAt:       new Date(raw.openedDate ?? raw.createdDate ?? Date.now()),
    closedAt:       raw.closedDate ? new Date(raw.closedDate) : null,
    businessDate,
    totalAmount,
    taxAmount,
    tipAmount,
    discountAmount,
    netRevenue:     totalAmount - taxAmount - tipAmount,
    itemCount,
    guestCount,
    diningOption:   normaliseDiningOption(String(raw.diningOption?.name ?? '')),
    orderSource:    normaliseOrderSource(String(raw.source ?? '')),
    paymentTypes,
    serverName:     raw.server?.firstName ? `${raw.server.firstName} ${raw.server.lastName ?? ''}`.trim() : null,
    tableName:      raw.table?.name ?? null,
    voided:         Boolean(raw.voided),
    voidReason:     raw.voidBusinessDate ? String(raw.voidBusinessDate) : null,
  };

  return { order, items };
}
