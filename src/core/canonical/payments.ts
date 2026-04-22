/**
 * Canonical Payments schema
 * Source systems: Stripe
 *
 * MongoDB:  payments, payment_customers, payment_subscriptions collections
 * FalkorDB: Payment, PaymentCustomer nodes
 * FK:       paymentId, customerId — same values in both stores
 */

export type PaymentsSource = 'stripe';

// ── Customer ──────────────────────────────────────────────────────────────────

export interface CanonicalPaymentCustomer {
  // ── Identity ─────────────────────────────────────────────────────────────
  customerId: string;         // PK — provider customer ID e.g. 'cus_xxx'
  source: PaymentsSource;

  // ── Profile ──────────────────────────────────────────────────────────────
  email: string | null;
  name: string | null;
  phone: string | null;
  description: string | null;

  // ── Metadata ─────────────────────────────────────────────────────────────
  currency: string | null;    // default currency ISO 4217
  balance: number;            // credit balance in smallest currency unit
  delinquent: boolean;
  metadata: Record<string, string>;
  createdAt: Date;
}

// ── Payment ───────────────────────────────────────────────────────────────────

export type PaymentStatus =
  | 'pending'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'refunded'
  | 'partially_refunded'
  | 'disputed';

export type PaymentMethod =
  | 'card'
  | 'bank_transfer'
  | 'wallet'      // Apple Pay, Google Pay
  | 'link'
  | 'other';

export interface CanonicalPayment {
  // ── Identity ─────────────────────────────────────────────────────────────
  paymentId: string;          // PK — provider payment intent / charge ID
  customerId: string | null;  // FK → PaymentCustomer.customerId
  source: PaymentsSource;

  // ── Amount ───────────────────────────────────────────────────────────────
  amount: number;             // in smallest currency unit (cents)
  amountCaptured: number;
  amountRefunded: number;
  currency: string;

  // ── Status ───────────────────────────────────────────────────────────────
  status: PaymentStatus;
  failureCode: string | null;
  failureMessage: string | null;

  // ── Payment method ───────────────────────────────────────────────────────
  method: PaymentMethod;
  cardBrand: string | null;   // 'visa', 'mastercard', etc.
  cardLast4: string | null;
  cardCountry: string | null;

  // ── Reference ────────────────────────────────────────────────────────────
  description: string | null;
  invoiceId: string | null;
  subscriptionId: string | null;
  metadata: Record<string, string>;
  createdAt: Date;
}

// ── Subscription ──────────────────────────────────────────────────────────────

export type SubscriptionStatus =
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'trialing'
  | 'paused'
  | 'incomplete';

export interface CanonicalSubscription {
  // ── Identity ─────────────────────────────────────────────────────────────
  subscriptionId: string;     // PK
  customerId: string;         // FK → PaymentCustomer.customerId
  source: PaymentsSource;

  // ── Plan ─────────────────────────────────────────────────────────────────
  planId: string;
  planName: string | null;
  amount: number;             // recurring amount in smallest currency unit
  currency: string;
  interval: 'day' | 'week' | 'month' | 'year';
  intervalCount: number;      // e.g. 3 for every 3 months

  // ── Status ───────────────────────────────────────────────────────────────
  status: SubscriptionStatus;
  trialStart: Date | null;
  trialEnd: Date | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAt: Date | null;
  canceledAt: Date | null;
  createdAt: Date;
}
