/**
 * Canonical Point-of-Sale schema
 * Source systems: Toast, Square, Clover
 *
 * MongoDB:  orders, order_items, locations collections
 * FalkorDB: Order, OrderItem, Location nodes
 * FK:       orderId, itemId, locationId — same values in both stores
 */

export type POSSource = 'toast' | 'square' | 'clover';

// ── Location ─────────────────────────────────────────────────────────────────

export interface CanonicalLocation {
  // ── Identity ─────────────────────────────────────────────────────────────
  locationId: string;         // PK — provider location/restaurant GUID
  source: POSSource;

  // ── Profile ──────────────────────────────────────────────────────────────
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string | null;
  timezone: string | null;
  phone: string | null;

  // ── Operational ──────────────────────────────────────────────────────────
  firstBusinessDate: number | null; // YYYYMMDD integer
  isActive: boolean;
}

// ── Order ─────────────────────────────────────────────────────────────────────

export type DiningOption = 'dine-in' | 'takeout' | 'delivery' | 'drive-thru' | 'online' | 'other';
export type OrderSource  = 'in-store' | 'online' | 'third-party' | 'kiosk' | 'other';

export interface CanonicalOrder {
  // ── Identity ─────────────────────────────────────────────────────────────
  orderId: string;            // PK — provider order GUID
  locationId: string;         // FK → Location.locationId
  source: POSSource;

  // ── Timing ───────────────────────────────────────────────────────────────
  openedAt: Date;
  closedAt: Date | null;
  businessDate: number;       // YYYYMMDD integer (provider's business day)

  // ── Revenue ──────────────────────────────────────────────────────────────
  totalAmount: number;        // gross (pre-tax, pre-tip)
  taxAmount: number;
  tipAmount: number;
  discountAmount: number;
  netRevenue: number;         // totalAmount - taxAmount - tipAmount

  // ── Order details ────────────────────────────────────────────────────────
  itemCount: number;
  guestCount: number;
  diningOption: DiningOption;
  orderSource: OrderSource;
  paymentTypes: string[];     // e.g. ['CREDIT', 'CASH']
  serverName: string | null;
  tableName: string | null;

  // ── Status ───────────────────────────────────────────────────────────────
  voided: boolean;
  voidReason: string | null;
}

// ── Order Item ────────────────────────────────────────────────────────────────

export interface CanonicalOrderItem {
  // ── Identity ─────────────────────────────────────────────────────────────
  itemId: string;             // PK — orderId + ':' + name (composite, stable)
  orderId: string;            // FK → Order.orderId
  locationId: string;         // FK → Location.locationId (denormalised for fast queries)
  source: POSSource;

  // ── Item details ─────────────────────────────────────────────────────────
  name: string;
  category: string | null;    // menu group e.g. 'Breakfast', 'Drinks'
  menuName: string | null;    // parent menu e.g. 'Brunch Menu'
  quantity: number;
  unitPrice: number;
  totalPrice: number;         // unitPrice × quantity (before mods)
  modifiers: string[];        // e.g. ['Extra shot', 'Oat milk']

  // ── Status ───────────────────────────────────────────────────────────────
  voided: boolean;
}

/**
 * Thin FalkorDB Order node — heavy fields (modifiers list, void reason) stay in Mongo
 */
export type OrderGraphNode = Pick<
  CanonicalOrder,
  | 'orderId'
  | 'locationId'
  | 'source'
  | 'openedAt'
  | 'closedAt'
  | 'businessDate'
  | 'totalAmount'
  | 'netRevenue'
  | 'tipAmount'
  | 'discountAmount'
  | 'itemCount'
  | 'guestCount'
  | 'diningOption'
  | 'orderSource'
  | 'paymentTypes'
  | 'serverName'
  | 'voided'
>;
