/**
 * Payments persistence — Stripe (and future payment providers).
 *
 * Aligns with the pre-existing canonical/payments.ts shape (status enum,
 * payment method, card details, refund tracking) and writes to:
 *   - Mongo `payments` collection (declared in schema.ts ENTITIES)
 *   - Mongo `payment_customers` collection
 *   - FalkorDB `:Payment` + `:PaymentCustomer` graph nodes
 *   - FalkorDB `(:Payment)-[:BY_CUSTOMER]->(:PaymentCustomer)` edges
 */

import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type { CanonicalPayment, CanonicalPaymentCustomer } from './payments.js';

export interface PersistPaymentsResult {
  paymentsWritten:  number;
  customersWritten: number;
  edgesWritten:     number;
}

export async function persistPayments(opts: {
  tenantId:  TenantId;
  payments:  CanonicalPayment[];
  customers?: CanonicalPaymentCustomer[];
}): Promise<PersistPaymentsResult> {
  const { tenantId, payments } = opts;
  if (payments.length === 0) {
    return { paymentsWritten: 0, customersWritten: 0, edgesWritten: 0 };
  }

  // Caller-supplied customers + any synthesised from payment.customerId
  const customerById = new Map<string, CanonicalPaymentCustomer>();
  for (const c of opts.customers ?? []) customerById.set(c.customerId, c);
  for (const p of payments) {
    if (p.customerId && !customerById.has(p.customerId)) {
      customerById.set(p.customerId, {
        customerId:  p.customerId,
        source:      p.source,
        email:       null,
        name:        null,
        phone:       null,
        description: null,
        currency:    p.currency,
        balance:     0,
        delinquent:  false,
        metadata:    {},
        createdAt:   p.createdAt,
      });
    }
  }
  const customers = Array.from(customerById.values());

  const db = await getTenantDb(tenantId);

  // ── 1. Mongo: customers first (FK target) ──────────────────────────────
  if (customers.length > 0) {
    await db.collection('payment_customers').bulkWrite(
      customers.map(c => ({
        updateOne: {
          filter: { customerId: c.customerId },
          update: { $set: c },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  // ── 2. Mongo: payments ─────────────────────────────────────────────────
  await db.collection('payments').bulkWrite(
    payments.map(p => ({
      updateOne: {
        filter: { paymentId: p.paymentId },
        update: { $set: p },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  // ── 3 + 4. FalkorDB: MERGE :PaymentCustomer + :Payment ────────────────
  if (customers.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $custs AS c
       MERGE (cust:PaymentCustomer { customerId: c.customerId })
       SET cust.email      = c.email,
           cust.name       = c.name,
           cust.source     = c.source,
           cust.delinquent = c.delinquent`,
      {
        custs: customers.map(c => ({
          customerId: c.customerId,
          email:      c.email,
          name:       c.name,
          source:     c.source,
          delinquent: c.delinquent,
        })),
      },
    );
  }

  await graphWrite(
    tenantId,
    `UNWIND $pays AS p
     MERGE (pay:Payment { paymentId: p.paymentId })
     SET pay.customerId     = p.customerId,
         pay.amount         = p.amount,
         pay.amountCaptured = p.amountCaptured,
         pay.amountRefunded = p.amountRefunded,
         pay.currency       = p.currency,
         pay.status         = p.status,
         pay.method         = p.method,
         pay.cardBrand      = p.cardBrand,
         pay.createdAt      = p.createdAt,
         pay.source         = p.source`,
    {
      pays: payments.map(p => ({
        paymentId:      p.paymentId,
        customerId:     p.customerId,
        amount:         p.amount,
        amountCaptured: p.amountCaptured,
        amountRefunded: p.amountRefunded,
        currency:       p.currency,
        status:         p.status,
        method:         p.method,
        cardBrand:      p.cardBrand,
        createdAt:      p.createdAt.toISOString(),
        source:         p.source,
      })),
    },
  );

  // ── 5. FalkorDB: BY_CUSTOMER edges ────────────────────────────────────
  const paymentsWithCustomer = payments.filter(p => p.customerId !== null);
  let edgesWritten = 0;
  if (paymentsWithCustomer.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (pay:Payment           { paymentId:  pair.paymentId })
       MATCH (cust:PaymentCustomer  { customerId: pair.customerId })
       MERGE (pay)-[:BY_CUSTOMER]->(cust)`,
      {
        pairs: paymentsWithCustomer.map(p => ({
          paymentId:  p.paymentId,
          customerId: p.customerId,
        })),
      },
    );
    edgesWritten = paymentsWithCustomer.length;
  }

  return {
    paymentsWritten:  payments.length,
    customersWritten: customers.length,
    edgesWritten,
  };
}
