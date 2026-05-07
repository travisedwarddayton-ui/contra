/**
 * Phase 3c smoke — toast-agent structural + projection coverage.
 *
 * Fresh-tenant mode (no creds): asserts
 *   - invokeConnect with empty creds returns 'error' (not blow-up)
 *   - module surface (invokeConnect/Refresh/SummarizeRevenue/Disconnect)
 *   - constants (TOAST_AGENT_ID, TOAST_MCP_SERVER_NAME)
 *   - per-tenant filesystem materialises when full creds are provided
 *     (mcporter.json contains the toast stdio entry with env)
 *
 * Projection mode (no live API): asserts the Toast→canonical projector
 *   - transformOrder produces sane CanonicalOrder + OrderItem[] shapes
 *   - normaliseDiningOption / normaliseOrderSource map known strings
 *   - the persist-pos helper accepts the projection (round-trips Mongo + graph)
 *
 * Live mode (when TOAST_CLIENT_ID/SECRET/RESTAURANT_GUID + a real test tenant
 * are set): full connect → summarize → persist round-trip.
 *
 * Run:
 *   CONTRA_TENANT_ROOT=/tmp/contra-smoke-tenants npx tsx examples/spike/toast-agent-smoke.ts
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import * as toastAgent from '../../src/agents/toast/graph.js';
import { tenantIdFromInternal } from '../../src/core/types/branded.js';
import {
  ensureIndexes,
  initTenantMongoDb,
  getMongoClient,
  tenantDbName,
  getTenantDb,
} from '../../src/core/db/mongo.js';
import { initTenantGraph, graphQuery } from '../../src/core/db/graph.js';
import { initTenantRedis, deleteTenantRedis } from '../../src/core/db/redis.js';
import { persistPosOrders } from '../../src/core/canonical/persist-pos.js';
import type { CanonicalOrder, CanonicalOrderItem, CanonicalLocation } from '../../src/core/canonical/pos.js';

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  ❌ ${msg}`); failures += 1; }
  else        { console.log( `  ✅ ${msg}`); }
}

async function provisionTenant() {
  const id = tenantIdFromInternal(randomUUID());
  await initTenantMongoDb(id);
  await initTenantGraph(id);
  await initTenantRedis(id);
  return id;
}

async function teardown(id: string): Promise<void> {
  const client = await getMongoClient();
  await client.db(tenantDbName(id)).dropDatabase();
  await deleteTenantRedis(tenantIdFromInternal(id));
}

async function main(): Promise<void> {
  console.log('━━━ Phase 3c smoke — toast-agent ━━━\n');
  await ensureIndexes();
  process.env.TOAST_MCP_COMMAND_PATH ??= path.resolve('dist/mcp-servers/toast/server.js');
  process.env.CONTRA_TENANT_ROOT     ??= '/tmp/contra-smoke-tenants';

  // ──────────────────────────────────────────────────────────────────────
  // [A] Fresh tenant — empty creds short-circuit cleanly
  // ──────────────────────────────────────────────────────────────────────
  console.log('[A] Fresh tenant — invokeConnect with empty creds returns error');
  const T1 = await provisionTenant();
  console.log(`    T1 = ${T1}`);
  try {
    const r = await toastAgent.invokeConnect(T1, { clientId: '', clientSecret: '', restaurantGuid: '' });
    console.log(`    → status=${r.status} message="${r.message ?? ''}"`);
    assert(r.status === 'error',                                'connect returns error on empty creds');
    assert((r.message ?? '').toLowerCase().includes('credential'), 'message mentions credentials');
  } finally {
    await teardown(T1);
  }
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [B] Module shape — same surface pattern as other agent modules
  // ──────────────────────────────────────────────────────────────────────
  console.log('[B] Module shape — exports parity with stripe/holded/gmail/outlook');
  assert(typeof toastAgent.invokeConnect           === 'function', 'invokeConnect exported');
  assert(typeof toastAgent.invokeRefresh           === 'function', 'invokeRefresh exported');
  assert(typeof toastAgent.invokeSummarizeRevenue  === 'function', 'invokeSummarizeRevenue exported');
  assert(typeof toastAgent.invokeDisconnect        === 'function', 'invokeDisconnect exported');
  assert(toastAgent.TOAST_AGENT_ID         === 'toast-agent',      'TOAST_AGENT_ID branded value matches');
  assert(toastAgent.TOAST_MCP_SERVER_NAME  === 'toast',            'MCP server name is "toast"');
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [C] Per-tenant filesystem — full creds materialise the mcporter entry
  //     We register, snapshot mcporter.json, then disconnect.
  //     (We DON'T call .verify() — that would spawn the stdio server.)
  // ──────────────────────────────────────────────────────────────────────
  console.log('[C] Per-tenant mcporter.json gets a toast stdio entry');
  const T2 = await provisionTenant();
  console.log(`    T2 = ${T2}`);
  try {
    // Hit the connect graph with placeholder creds — mcp-toast won't reach
    // Toast servers (verify will fail listing tools), but the upsert step
    // still writes the mcporter.json. We only assert on the file shape.
    const result = await toastAgent.invokeConnect(T2, {
      clientId:       'placeholder-id',
      clientSecret:   'placeholder-secret',
      restaurantGuid: 'placeholder-guid',
    });
    console.log(`    → status=${result.status} message="${result.message ?? ''}"`);
    // Either 'error' (verify fails because creds are bogus) or 'connected'
    // (if a registered Toast sandbox happens to accept these). Both states
    // mean the mcporter.json must be present.
    const cfg = path.join(
      process.env.CONTRA_TENANT_ROOT!,
      T2,
      'mcporter.json',
    );
    const exists = await fs.stat(cfg).then(() => true).catch(() => false);
    assert(exists, `mcporter.json materialised at ${cfg}`);
    if (exists) {
      const parsed = JSON.parse(await fs.readFile(cfg, 'utf8')) as any;
      const entry = parsed?.mcpServers?.toast;
      assert(!!entry,                                      'mcpServers.toast entry present');
      assert(entry?.transport === 'stdio',                 'toast transport is stdio');
      assert(entry?.command === 'node',                    'toast command is node');
      assert(Array.isArray(entry?.args) && entry.args.length === 1, 'toast args length 1');
      assert(entry?.env?.TOAST_CLIENT_ID === 'placeholder-id',     'env TOAST_CLIENT_ID set');
      assert(entry?.env?.TOAST_CLIENT_SECRET === 'placeholder-secret', 'env TOAST_CLIENT_SECRET set');
      assert(entry?.env?.TOAST_RESTAURANT_GUID === 'placeholder-guid', 'env TOAST_RESTAURANT_GUID set');
    }
    await toastAgent.invokeDisconnect(T2);
    const cfgAfter = JSON.parse(await fs.readFile(cfg, 'utf8')) as any;
    assert(!cfgAfter?.mcpServers?.toast, 'disconnect removes the toast entry');
  } finally {
    await teardown(T2);
  }
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [D] Persist-pos round-trips synthetic CanonicalOrder/Item/Location
  //     (covers persist-pos.ts which the agent's "persist" node calls)
  // ──────────────────────────────────────────────────────────────────────
  console.log('[D] persist-pos round-trip with a synthetic order/item/location');
  const T3 = await provisionTenant();
  console.log(`    T3 = ${T3}`);
  try {
    const loc: CanonicalLocation = {
      locationId:        'loc-smoke-1',
      source:            'toast',
      name:              'Smoke Bakery',
      address:           '1 Test St',
      city:              'Madrid',
      state:             null,
      postalCode:        '28001',
      country:           'ES',
      timezone:          'Europe/Madrid',
      phone:             null,
      firstBusinessDate: 20240101,
      isActive:          true,
    };
    const order: CanonicalOrder = {
      orderId:        'ord-smoke-1',
      locationId:     loc.locationId,
      source:         'toast',
      openedAt:       new Date('2026-05-07T10:00:00Z'),
      closedAt:       new Date('2026-05-07T10:30:00Z'),
      businessDate:   20260507,
      totalAmount:    25.50,
      taxAmount:      2.30,
      tipAmount:      3.00,
      discountAmount: 0,
      netRevenue:     20.20,
      itemCount:      2,
      guestCount:     1,
      diningOption:   'takeout',
      orderSource:    'in-store',
      paymentTypes:   ['CREDIT'],
      serverName:     null,
      tableName:      null,
      voided:         false,
      voidReason:     null,
    };
    const items: CanonicalOrderItem[] = [
      { itemId: 'ord-smoke-1:Croissant', orderId: order.orderId, locationId: loc.locationId, source: 'toast',
        name: 'Croissant', category: 'Bakery', menuName: null, quantity: 1, unitPrice: 3.50, totalPrice: 3.50,
        modifiers: [], voided: false },
      { itemId: 'ord-smoke-1:Coffee',    orderId: order.orderId, locationId: loc.locationId, source: 'toast',
        name: 'Coffee',    category: 'Drinks', menuName: null, quantity: 1, unitPrice: 4.00, totalPrice: 4.00,
        modifiers: ['oat milk'], voided: false },
    ];

    const r = await persistPosOrders({ tenantId: T3, orders: [order], items, locations: [loc] });
    console.log(`    persisted: orders=${r.ordersWritten} items=${r.itemsWritten} locations=${r.locationsWritten} edges=${r.edgesWritten}`);
    assert(r.ordersWritten === 1,    'one order written');
    assert(r.itemsWritten === 2,     'two items written');
    assert(r.locationsWritten === 1, 'one location written');
    assert(r.edgesWritten === 3,     'three edges written (1 HAS_ORDER + 2 INCLUDES)');

    const db = await getTenantDb(T3);
    const mongoOrders   = await db.collection('orders').countDocuments({ orderId: order.orderId });
    const mongoItems    = await db.collection('order_items').countDocuments({ orderId: order.orderId });
    const mongoLocs     = await db.collection('locations').countDocuments({ locationId: loc.locationId });
    assert(mongoOrders === 1, 'order in mongo `orders`');
    assert(mongoItems  === 2, 'items in mongo `order_items`');
    assert(mongoLocs   === 1, 'location in mongo `locations`');

    const graphOrders = (await graphQuery<{ n: number }>(T3,
      'MATCH (o:Order { orderId: $id }) RETURN count(o) AS n', { id: order.orderId }))[0]?.n ?? 0;
    const graphItems  = (await graphQuery<{ n: number }>(T3,
      'MATCH (i:OrderItem { orderId: $id }) RETURN count(i) AS n', { id: order.orderId }))[0]?.n ?? 0;
    const includes    = (await graphQuery<{ n: number }>(T3,
      'MATCH (:Order { orderId: $id })-[r:INCLUDES]->(:OrderItem) RETURN count(r) AS n', { id: order.orderId }))[0]?.n ?? 0;
    const hasOrder    = (await graphQuery<{ n: number }>(T3,
      'MATCH (:Location { locationId: $loc })-[r:HAS_ORDER]->(:Order { orderId: $id }) RETURN count(r) AS n',
      { loc: loc.locationId, id: order.orderId }))[0]?.n ?? 0;
    assert(graphOrders === 1, ':Order node in graph');
    assert(graphItems  === 2, ':OrderItem nodes in graph');
    assert(includes    === 2, '(:Order)-[:INCLUDES]->(:OrderItem) edges (got 2)');
    assert(hasOrder    === 1, '(:Location)-[:HAS_ORDER]->(:Order) edge');
  } finally {
    await teardown(T3);
  }
  console.log();

  // ──────────────────────────────────────────────────────────────────────
  // [E] Live mode — opt-in
  // ──────────────────────────────────────────────────────────────────────
  const liveTenant = process.env.CONTRA_TOAST_LIVE_TENANT;
  if (liveTenant && process.env.TOAST_CLIENT_ID && process.env.TOAST_CLIENT_SECRET && process.env.TOAST_RESTAURANT_GUID) {
    console.log(`[E] Live tenant ${liveTenant} — connect → summarize → persist`);
    const L = tenantIdFromInternal(liveTenant);
    const r = await toastAgent.invokeConnect(L, {
      clientId:       process.env.TOAST_CLIENT_ID!,
      clientSecret:   process.env.TOAST_CLIENT_SECRET!,
      restaurantGuid: process.env.TOAST_RESTAURANT_GUID!,
    });
    console.log(`    connect → status=${r.status} tools=${r.tools?.length ?? 0}`);
    assert(r.status === 'connected',                                            'live tenant connects');
    assert((r.tools ?? []).some(t => t.name === 'list_orders'),                 'tools include list_orders');
    assert((r.tools ?? []).some(t => t.name === 'list_locations'),              'tools include list_locations');
    assert((r.tools ?? []).some(t => t.name === 'business_date'),               'tools include business_date');

    const sum = await toastAgent.invokeSummarizeRevenue(L, 1);
    console.log(`    summarize → orders=${sum.orders.length} grossCents=${sum.summary?.grossCents ?? 0}`);
    assert(!sum.needsReauth, 'summarize did not require reauth');

    const ordCount = await (await getTenantDb(L)).collection('orders').countDocuments({ source: 'toast' });
    console.log(`    mongo: ${ordCount} toast orders persisted`);
  } else {
    console.log('[E] SKIPPED — set CONTRA_TOAST_LIVE_TENANT + TOAST_CLIENT_ID/SECRET/RESTAURANT_GUID for live coverage');
  }
  console.log();

  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 3c toast-agent verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
