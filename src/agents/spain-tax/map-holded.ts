/**
 * Map Contra's canonical Holded transactions → spain-tax :TaxpayerFact dicts.
 *
 * spain-tax's ingest_facts_graph does validation + CategoryMapping (holded_category
 * → PGC account) + eligibility classification, so we only need to populate the
 * fields we can derive from a CanonicalTransaction; the backend enriches the rest.
 *
 * FactKind mapping (spain-tax enums.py FactKind):
 *   invoice                    → FacturaEmitida  (income)
 *   bill                       → FacturaRecibida (received supplier invoice)
 *   expense                    → Gasto
 *   bill_payment | payment     → Pago
 *   (expense whose account looks like inmovilizado/equipment → Activo)
 */

import type { CanonicalTransaction } from '../../core/canonical/finance.js';

export type TaxpayerFactDict = Record<string, any>;

// Heuristic: does this expense look like a depreciable fixed asset (inmovilizado)?
const ASSET_HINTS = /inmoviliz|equipo|ordenador|portátil|portatil|hardware|maquinaria|mobiliario|amortiz|2[01]\d{1}/i;

function factKind(t: CanonicalTransaction): string {
  switch (t.type) {
    case 'invoice':
    case 'deposit':
      return 'FacturaEmitida';
    case 'bill':
      return ASSET_HINTS.test(`${t.accountName ?? ''} ${t.accountCode ?? ''} ${t.description ?? ''}`)
        ? 'Activo' : 'FacturaRecibida';
    case 'expense':
      return ASSET_HINTS.test(`${t.accountName ?? ''} ${t.accountCode ?? ''} ${t.description ?? ''}`)
        ? 'Activo' : 'Gasto';
    case 'payment':
    case 'bill_payment':
      return 'Pago';
    default:
      return 'Gasto';
  }
}

function periodFields(d: Date): { period_year: number; period_quarter: number; period_month: number } {
  const dt = d instanceof Date ? d : new Date(d);
  const m = dt.getUTCMonth() + 1;
  return { period_year: dt.getUTCFullYear(), period_quarter: Math.floor((m - 1) / 3) + 1, period_month: m };
}

export function holdedTxnToFact(t: CanonicalTransaction): TaxpayerFactDict {
  const kind = factKind(t);
  const isIncome = kind === 'FacturaEmitida';
  const dt = t.date instanceof Date ? t.date : new Date(t.date);
  const amountEur = t.currency === 'EUR' ? Math.abs(t.amount) : Math.abs(t.amount); // fx handled backend-side if rate absent

  const fact: TaxpayerFactDict = {
    // stable, idempotent id so re-ingests upsert rather than duplicate
    fact_id: `holded:${t.transactionId}`,
    source: 'holded',
    kind,
    external_id: t.transactionId,
    numero_factura: t.reference ?? '',
    ...periodFields(dt),
    fecha: dt.toISOString().slice(0, 10),
    amount_eur: amountEur,
    amount_original: t.amount,
    currency: t.currency || 'EUR',
    // raw source category → CategoryMapping node resolves PGC account + eligibility
    holded_category: t.accountName ?? t.accountCode ?? '',
    pgc_account: t.accountCode ?? '',
    concepto: t.description ?? t.memo ?? t.accountName ?? '',
    counterparty_name: t.partyName ?? '',
    counterparty_country: 'ES',
    direction: isIncome ? 'income' : 'expense',
  };

  if (kind === 'Activo') {
    fact.asset_valor_adquisicion_eur = amountEur;
    fact.asset_in_service_at = fact.fecha;
    fact.asset_grupo_pgc = 2;
  }
  return fact;
}

export function mapHoldedTransactions(txns: CanonicalTransaction[]): TaxpayerFactDict[] {
  return txns
    .filter((t) => t && t.transactionId && Number.isFinite(t.amount))
    .map(holdedTxnToFact);
}
