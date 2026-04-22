/**
 * Toast POS connector — initial sync
 * Toast API → CanonicalOrder + CanonicalOrderItem + CanonicalLocation → MongoDB + FalkorDB
 *
 * Graph built:
 *   (Location)-[:HAS_ORDER]->(Order)-[:INCLUDES]->(OrderItem)
 */

import { integrationsCol } from '../../../core/db/mongo.js';
import { graphWrite } from '../../../core/db/graph.js';
import { ingestBatch, type CypherOp } from '../../../core/ingest/writer.js';
import type {
  CanonicalOrder,
  CanonicalOrderItem,
  CanonicalLocation,
  DiningOption,
  OrderSource,
} from '../../../core/canonical/pos.js';

// ---------------------------------------------------------------------------
// Toast API
// ---------------------------------------------------------------------------

const TOAST_BASE = 'https://ws-api.toasttab.com';

async function toastGet(path: string, token: string, restaurantGuid: string): Promise<any> {
  const res = await fetch(`${TOAST_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Toast-Restaurant-External-ID': restaurantGuid,
    },
  });
  if (!res.ok) throw new Error(`Toast API ${res.status} on ${path}`);
  return res.json();
}

async function getToastToken(clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(`${TOAST_BASE}/authentication/v1/authentication/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId,
      clientSecret,
      userAccessType: 'TOAST_MACHINE_CLIENT',
    }),
  });
  if (!res.ok) throw new Error(`Toast auth failed: ${res.status}`);
  const data = await res.json() as any;
  return data.token?.accessToken ?? data.accessToken;
}

// ---------------------------------------------------------------------------
// Transform helpers
// ---------------------------------------------------------------------------

function normaliseDiningOption(raw: string): DiningOption {
  const lower = raw.toLowerCase();
  if (lower.includes('dine') || lower.includes('eat')) return 'dine-in';
  if (lower.includes('take') || lower.includes('pickup')) return 'takeout';
  if (lower.includes('deliver')) return 'delivery';
  if (lower.includes('drive')) return 'drive-thru';
  if (lower.includes('online')) return 'online';
  return 'other';
}

function normaliseOrderSource(raw: string): OrderSource {
  const lower = raw.toLowerCase();
  if (lower.includes('online') || lower.includes('web')) return 'online';
  if (lower.includes('third') || lower.includes('3rd') || lower.includes('doordash') ||
      lower.includes('ubereats') || lower.includes('grubhub')) return 'third-party';
  if (lower.includes('kiosk')) return 'kiosk';
  return 'in-store';
}

function transformLocation(raw: any): CanonicalLocation {
  return {
    locationId:        raw.guid,
    source:            'toast',
    name:              raw.general?.name ?? raw.name ?? 'Unknown',
    address:           raw.location?.address1 ?? null,
    city:              raw.location?.city ?? null,
    state:             raw.location?.stateCode ?? null,
    postalCode:        raw.location?.zip ?? null,
    country:           'US',
    timezone:          raw.general?.timeZone ?? null,
    phone:             raw.location?.phone ?? null,
    firstBusinessDate: raw.general?.firstBusinessDate ?? null,
    isActive:          true,
  };
}

function transformOrder(raw: any, locationId: string): CanonicalOrder {
  let totalAmount = 0, taxAmount = 0, tipAmount = 0, discountAmount = 0;
  const paymentTypes = new Set<string>();

  for (const check of raw.checks ?? []) {
    totalAmount  += check.totalAmount  ?? 0;
    taxAmount    += check.taxAmount    ?? 0;
    for (const p of check.payments ?? []) {
      tipAmount += p.tipAmount ?? 0;
      if (p.type) paymentTypes.add(p.type);
    }
    for (const d of check.appliedDiscounts ?? []) {
      discountAmount += d.discountAmount ?? 0;
    }
  }

  totalAmount    = Math.round(totalAmount    * 100) / 100;
  taxAmount      = Math.round(taxAmount      * 100) / 100;
  tipAmount      = Math.round(tipAmount      * 100) / 100;
  discountAmount = Math.round(discountAmount * 100) / 100;

  const server = raw.server
    ? `${raw.server.firstName ?? ''} ${raw.server.lastName ?? ''}`.trim()
    : null;

  return {
    orderId:       raw.guid,
    locationId,
    source:        'toast',
    openedAt:      new Date(raw.openedDate),
    closedAt:      raw.closedDate ? new Date(raw.closedDate) : null,
    businessDate:  raw.businessDate,
    totalAmount,
    taxAmount,
    tipAmount,
    discountAmount,
    netRevenue:    Math.round((totalAmount - taxAmount - tipAmount) * 100) / 100,
    itemCount:     0, // filled below
    guestCount:    raw.numberOfGuests ?? 1,
    diningOption:  normaliseDiningOption(raw.diningOption?.name ?? ''),
    orderSource:   normaliseOrderSource(raw.source ?? ''),
    paymentTypes:  [...paymentTypes],
    serverName:    server || null,
    tableName:     raw.table?.name ?? null,
    voided:        raw.voided ?? false,
    voidReason:    null,
  };
}

function transformItems(raw: any, locationId: string): CanonicalOrderItem[] {
  const items: CanonicalOrderItem[] = [];
  for (const check of raw.checks ?? []) {
    for (const sel of check.selections ?? []) {
      if (sel.voided) continue;
      const qty = sel.quantity ?? 1;
      items.push({
        itemId:     `${raw.guid}:${sel.displayName}`,
        orderId:    raw.guid,
        locationId,
        source:     'toast',
        name:       sel.displayName,
        category:   sel.itemGroup?.name ?? null,
        menuName:   null,
        quantity:   qty,
        unitPrice:  Math.round((sel.price ?? 0) * 100) / 100,
        totalPrice: Math.round((sel.price ?? 0) * qty * 100) / 100,
        modifiers:  (sel.modifiers ?? []).map((m: any) => m.displayName).filter(Boolean),
        voided:     false,
      });
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// FalkorDB relationship builders
// ---------------------------------------------------------------------------

function orderRelationships(order: CanonicalOrder): CypherOp[] {
  return [{
    cypher: `MATCH (l:Location {locationId: $locationId}), (o:Order {orderId: $orderId})
             MERGE (l)-[:HAS_ORDER]->(o)`,
    params: { locationId: order.locationId, orderId: order.orderId },
  }];
}

function itemRelationships(item: CanonicalOrderItem): CypherOp[] {
  return [{
    cypher: `MATCH (o:Order {orderId: $orderId}), (i:OrderItem {itemId: $itemId})
             MERGE (o)-[:INCLUDES]->(i)`,
    params: { orderId: item.orderId, itemId: item.itemId },
  }];
}

function orderEmbeddingText(order: CanonicalOrder): string {
  const date = String(order.businessDate);
  const dateStr = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  return [
    `Date: ${dateStr}`,
    `Revenue: $${order.netRevenue.toFixed(2)}`,
    `Tips: $${order.tipAmount.toFixed(2)}`,
    order.discountAmount > 0 ? `Discount: $${order.discountAmount.toFixed(2)}` : null,
    `Dining: ${order.diningOption}`,
    `Source: ${order.orderSource}`,
    `Guests: ${order.guestCount}`,
    `Payment: ${order.paymentTypes.join('+')}`,
    order.serverName ? `Server: ${order.serverName}` : null,
  ].filter(Boolean).join(' | ');
}

// ---------------------------------------------------------------------------
// Toast MongoDB collections (thin accessors — no canonical col helper needed)
// ---------------------------------------------------------------------------

async function getCol(tenantId: string, name: string) {
  const { tenantDbName } = await import('../../../core/db/mongo.js');
  const { createClient: _, ...rest } = await import('mongodb') as any;
  // We need the MongoClient — re-use via the existing driver
  const { emailsCol } = await import('../../../core/db/mongo.js');
  // Hack: use emailsCol to get at the db, then switch collection
  const emailCol = await emailsCol(tenantId);
  return (emailCol as any).s?.db?.collection(name) ?? emailCol.db?.collection(name);
}

// Simpler: import from db layer directly
import { type Db } from 'mongodb';

async function tenantCollection(tenantId: string, collection: string) {
  // Access via the graph module's client isn't possible, but we can
  // reach via the mongo module's internal client
  const mongo = await import('../../../core/db/mongo.js');
  // Use a known collection accessor to reach the right DB, then switch
  const col = await mongo.emailsCol(tenantId);
  // col.s.db is the Db handle in mongodb driver
  const db: Db = (col as any).s?.db ?? (col as any).db;
  return db.collection(collection);
}

// ---------------------------------------------------------------------------
// Main sync entry point
// ---------------------------------------------------------------------------

export async function syncToast(
  tenantId: string,
  limit = 100,
): Promise<{ written: number; embedded: number }> {
  // Load stored credentials
  const col     = await integrationsCol(tenantId);
  const intg    = await col.findOne({ integrationId: 'toast' });
  if (!intg?.config) throw new Error('Toast credentials not configured');

  const { clientId, clientSecret, restaurantGuids } = intg.config as {
    clientId: string;
    clientSecret: string;
    restaurantGuids: string[];
  };

  if (!clientId || !clientSecret || !restaurantGuids?.length) {
    throw new Error('Toast config missing clientId, clientSecret, or restaurantGuids');
  }

  const token = await getToastToken(clientId, clientSecret);

  let totalWritten = 0;
  let totalEmbedded = 0;

  for (const restaurantGuid of restaurantGuids) {
    // Fetch & upsert location
    const rawInfo = await toastGet(`/restaurants/v1/restaurants/${restaurantGuid}`, token, restaurantGuid)
      .catch(() => null);
    const location = rawInfo ? transformLocation(rawInfo) : null;

    if (location) {
      const locCol = await tenantCollection(tenantId, 'locations');
      await locCol.updateOne(
        { locationId: location.locationId },
        { $set: location },
        { upsert: true },
      );
      await graphWrite(
        tenantId,
        `MERGE (l:Location {locationId: $locationId}) SET l += $props`,
        { locationId: location.locationId, props: { name: location.name, city: location.city, state: location.state, source: 'toast' } },
      );
    }

    // Fetch today's orders (businessDate = today)
    const today = new Date();
    const bd = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const rawOrders = await toastGet(
      `/orders/v2/orders?businessDate=${bd}&pageSize=${limit}`,
      token,
      restaurantGuid,
    ).catch(() => ({ orders: [] }));

    const orders: CanonicalOrder[] = [];
    const allItems: CanonicalOrderItem[] = [];

    for (const raw of (rawOrders.orders ?? rawOrders ?? []).slice(0, limit)) {
      if (raw.deleted) continue;
      const order = transformOrder(raw, restaurantGuid);
      const items = transformItems(raw, restaurantGuid);
      order.itemCount = items.length;
      orders.push(order);
      allItems.push(...items);
    }

    // Write orders
    const orderCol = await tenantCollection(tenantId, 'orders');
    const { written: ow, embedded: oe } = await ingestBatch(orderCol, {
      tenantId,
      collection: 'orders',
      records: orders,
      toMongoDoc:      r => ({ ...r }),
      toGraphNode:     r => ({
        orderId: r.orderId, locationId: r.locationId, source: r.source,
        openedAt: r.openedAt.toISOString(), businessDate: r.businessDate,
        totalAmount: r.totalAmount, netRevenue: r.netRevenue,
        diningOption: r.diningOption, voided: r.voided,
      }),
      toEmbeddingText: orderEmbeddingText,
      buildCypher:     orderRelationships,
    });

    // Write order items
    const itemCol = await tenantCollection(tenantId, 'order_items');
    const { written: iw } = await ingestBatch(itemCol, {
      tenantId,
      collection: 'order_items',
      records: allItems,
      toMongoDoc:  r => ({ ...r }),
      toGraphNode: r => ({
        itemId: r.itemId, orderId: r.orderId, name: r.name,
        category: r.category, quantity: r.quantity, totalPrice: r.totalPrice,
      }),
      buildCypher: itemRelationships,
    });

    totalWritten  += ow + iw;
    totalEmbedded += oe;
    console.log(`[toast] ${restaurantGuid}: ${ow} orders, ${iw} items, ${oe} embedded`);
  }

  return { written: totalWritten, embedded: totalEmbedded };
}
