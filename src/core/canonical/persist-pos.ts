/**
 * POS persistence — Toast / Square / Clover orders, items, locations.
 *
 * Aligns with canonical/pos.ts and writes to:
 *   - Mongo `orders`, `order_items`, `locations` collections
 *   - FalkorDB :Order, :OrderItem, :Location nodes
 *   - Edges:
 *       (:Location)-[:HAS_ORDER]->(:Order)
 *       (:Order)-[:INCLUDES]->(:OrderItem)
 */

import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type { CanonicalOrder, CanonicalOrderItem, CanonicalLocation } from './pos.js';

export interface PersistPosResult {
  ordersWritten:    number;
  itemsWritten:     number;
  locationsWritten: number;
  edgesWritten:     number;
}

export async function persistPosOrders(opts: {
  tenantId:  TenantId;
  orders:    CanonicalOrder[];
  items:     CanonicalOrderItem[];
  locations: CanonicalLocation[];
}): Promise<PersistPosResult> {
  const { tenantId, orders, items, locations } = opts;

  const db = await getTenantDb(tenantId);

  // ── 1. Mongo: locations (FK target) ───────────────────────────────────
  if (locations.length > 0) {
    await db.collection('locations').bulkWrite(
      locations.map(l => ({
        updateOne: {
          filter: { locationId: l.locationId },
          update: { $set: l },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  // ── 2. Mongo: orders ──────────────────────────────────────────────────
  if (orders.length > 0) {
    await db.collection('orders').bulkWrite(
      orders.map(o => ({
        updateOne: {
          filter: { orderId: o.orderId },
          update: { $set: o },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  // ── 3. Mongo: order_items ─────────────────────────────────────────────
  if (items.length > 0) {
    await db.collection('order_items').bulkWrite(
      items.map(i => ({
        updateOne: {
          filter: { itemId: i.itemId },
          update: { $set: i },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  // ── 4 + 5. FalkorDB: MERGE :Location, :Order, :OrderItem nodes ────────
  if (locations.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $locs AS l
       MERGE (loc:Location { locationId: l.locationId })
       SET loc.name     = l.name,
           loc.timezone = l.timezone,
           loc.source   = l.source,
           loc.isActive = l.isActive`,
      { locs: locations.map(l => ({
        locationId: l.locationId, name: l.name, timezone: l.timezone, source: l.source, isActive: l.isActive,
      })) },
    );
  }

  if (orders.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $ords AS o
       MERGE (ord:Order { orderId: o.orderId })
       SET ord.locationId   = o.locationId,
           ord.openedAt     = o.openedAt,
           ord.closedAt     = o.closedAt,
           ord.businessDate = o.businessDate,
           ord.totalAmount  = o.totalAmount,
           ord.netRevenue   = o.netRevenue,
           ord.itemCount    = o.itemCount,
           ord.diningOption = o.diningOption,
           ord.voided       = o.voided,
           ord.source       = o.source`,
      { ords: orders.map(o => ({
        orderId:      o.orderId,
        locationId:   o.locationId,
        openedAt:     o.openedAt.toISOString(),
        closedAt:     o.closedAt ? o.closedAt.toISOString() : null,
        businessDate: o.businessDate,
        totalAmount:  o.totalAmount,
        netRevenue:   o.netRevenue,
        itemCount:    o.itemCount,
        diningOption: o.diningOption,
        voided:       o.voided,
        source:       o.source,
      })) },
    );
  }

  if (items.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $items AS i
       MERGE (it:OrderItem { itemId: i.itemId })
       SET it.orderId    = i.orderId,
           it.locationId = i.locationId,
           it.name       = i.name,
           it.category   = i.category,
           it.quantity   = i.quantity,
           it.unitPrice  = i.unitPrice,
           it.totalPrice = i.totalPrice,
           it.voided     = i.voided,
           it.source     = i.source`,
      { items: items.map(i => ({
        itemId:     i.itemId,
        orderId:    i.orderId,
        locationId: i.locationId,
        name:       i.name,
        category:   i.category,
        quantity:   i.quantity,
        unitPrice:  i.unitPrice,
        totalPrice: i.totalPrice,
        voided:     i.voided,
        source:     i.source,
      })) },
    );
  }

  // ── 6. Edges ───────────────────────────────────────────────────────────
  let edgesWritten = 0;
  if (orders.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (loc:Location { locationId: pair.locationId })
       MATCH (ord:Order    { orderId:    pair.orderId })
       MERGE (loc)-[:HAS_ORDER]->(ord)`,
      { pairs: orders.map(o => ({ locationId: o.locationId, orderId: o.orderId })) },
    );
    edgesWritten += orders.length;
  }
  if (items.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (ord:Order     { orderId: pair.orderId })
       MATCH (it:OrderItem  { itemId:  pair.itemId })
       MERGE (ord)-[:INCLUDES]->(it)`,
      { pairs: items.map(i => ({ orderId: i.orderId, itemId: i.itemId })) },
    );
    edgesWritten += items.length;
  }

  return {
    ordersWritten:    orders.length,
    itemsWritten:     items.length,
    locationsWritten: locations.length,
    edgesWritten,
  };
}
