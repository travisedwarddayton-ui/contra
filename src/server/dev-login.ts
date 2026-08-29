/**
 * Dev-only login + Holded seed — for validating the Holded → spain-tax flow
 * without configuring Google/Microsoft OAuth.
 *
 * GUARDED: only mounts when CONTRA_DEV_LOGIN=1. Never enable in production.
 *
 *   GET /dev/login   — get-or-create a test tenant, set the session, and seed
 *                      sample Holded transactions if the tenant has none.
 *                      Then you can call POST /api/agents/spain-tax/optimise.
 */

import type { Express, Request } from 'express';
import { getOrCreateTenant } from '../core/tenant.js';
import { persistFinanceTransactions } from '../core/canonical/persist-finance.js';
import { getTenantDb } from '../core/db/mongo.js';
import type { TenantId } from '../core/types/branded.js';
import type { CanonicalTransaction } from '../core/canonical/finance.js';

function sampleHoldedTransactions(): CanonicalTransaction[] {
  const base = {
    source: 'holded' as const,
    postingDate: null,
    period: '2024',
    currency: 'EUR',
    offsetAccountId: null,
    memo: null,
  };
  const mk = (o: Partial<CanonicalTransaction> & { transactionId: string }): CanonicalTransaction =>
    ({
      debit: 0, credit: 0, reference: null, description: null,
      partyId: null, partyName: null, partyType: null, accountCode: null,
      ...base, ...o,
    }) as CanonicalTransaction;

  return [
    mk({
      transactionId: 'holded-bill-macbook', type: 'bill', date: new Date('2024-03-15'),
      amount: 1200, debit: 1200, accountId: '217', accountName: 'Equipos para procesos de información',
      accountCode: '217', reference: 'FAC-2024-014', description: 'Apple MacBook Pro 14"',
      partyId: 'ktuin', partyName: 'K-tuin', partyType: 'vendor',
    }),
    mk({
      transactionId: 'holded-exp-internet', type: 'expense', date: new Date('2024-04-02'),
      amount: 600, debit: 600, accountId: '628', accountName: 'Suministros',
      accountCode: '628', reference: 'MOV-0402', description: 'Internet y teléfono oficina (anual)',
      partyId: 'movistar', partyName: 'Movistar', partyType: 'vendor',
    }),
    mk({
      transactionId: 'holded-inv-client', type: 'invoice', date: new Date('2024-05-20'),
      amount: 5000, credit: 5000, accountId: '700', accountName: 'Ventas',
      accountCode: '700', reference: 'INV-2024-031', description: 'Servicios de consultoría',
      partyId: 'client-acme', partyName: 'ACME SL', partyType: 'customer',
    }),
  ];
}

export function attachDevLoginRoutes(app: Express): void {
  if (process.env.CONTRA_DEV_LOGIN !== '1') return;

  app.get('/dev/login', async (req: Request, res) => {
    try {
      const tenant = await getOrCreateTenant({
        personId: 'dev-person-holded',
        name: 'Dev Tester (Holded)',
        primaryEmail: 'dev@contra.local',
        provider: 'google',
      });
      (req.session as any).user = {
        tenantId: tenant.tenantId,
        personId: tenant.personId,
        email: tenant.primaryEmail,
        name: tenant.name,
        provider: tenant.provider,
      };

      // Seed sample Holded transactions if none exist yet.
      const db = await getTenantDb(tenant.tenantId as TenantId);
      const have = await db.collection('transactions').countDocuments({ source: 'holded' });
      let seeded = 0;
      if (have === 0) {
        const r = await persistFinanceTransactions({
          tenantId: tenant.tenantId as TenantId,
          transactions: sampleHoldedTransactions(),
        });
        seeded = r.transactionsWritten;
      }

      // Default: drop into the REAL Contra dashboard (logged in). ?json=1 for the raw payload.
      if (req.query.json) {
        res.json({ ok: true, tenantId: tenant.tenantId, holdedTransactions: have || seeded });
      } else {
        res.redirect('/healthcheck.html');
      }
    } catch (e: any) {
      console.warn(`[dev/login] ${e?.message ?? e}`);
      res.status(500).json({ error: String(e?.message ?? e) });
    }
  });
}
