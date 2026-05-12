/**
 * Embedding-model policy for RAG across integrations.
 *
 * One rule, enforced everywhere (Travis 2026-05-12 directive):
 *
 *   Financial integrations  →  voyage-finance-2   (1024-dim, finance-tuned)
 *   Everything else         →  voyage-3-lite      (512-dim,  general)
 *
 * "Financial" means the integration's IntegrationMeta.category is one of
 * `finance`, `payments`, or `banking`. Holded (Spanish accounting),
 * TurboTax (US tax), Stripe (payments), QuickBooks, Restaurant365, and
 * any future Plaid/Mercury/Wise integrations all qualify automatically
 * from their catalog entry — no per-integration switch statements.
 *
 * The IngestionGraph for every financial integration runs
 * `assertFinancialEmbeddingModel()` as its first node so a misconfigured
 * embedder fails the ingest cleanly with status='failed' instead of
 * silently RAG-ing on the wrong representation.
 *
 * Why finance-tuned matters:
 *   voyage-finance-2 was trained on invoices, financial filings,
 *   regulatory documents, and transactional text. It distinguishes
 *   "deferred revenue" from "accrued revenue", "A/R aging bucket" from
 *   "depreciation schedule", and clusters domain-specific abbreviations
 *   (COGS, EBITDA, MoM, A/P) that voyage-3-lite would treat as opaque
 *   tokens. RAG retrieval on transactions/invoices is meaningfully
 *   better — both recall and precision — with the finance model.
 */

import { INTEGRATION_CATALOG } from '../../integrations/registry.js';
import type { IntegrationCategory } from '../types.js';

// ── Constants ──────────────────────────────────────────────────────────────

export const EMBEDDING_MODEL_FINANCE = 'voyage-finance-2';
export const EMBEDDING_MODEL_DEFAULT = 'voyage-3-lite';

/** Embedding dimension by model — used for FalkorDB vector-index DDL and
 *  defensive shape checks at the storage boundary. Don't hardcode 512 or
 *  1024 anywhere else; read from this map. */
export const EMBEDDING_DIM_BY_MODEL: Record<string, number> = {
  [EMBEDDING_MODEL_FINANCE]: 1024,
  [EMBEDDING_MODEL_DEFAULT]: 512,
};

/** Categories that route to the financial embedder. Set rather than
 *  array — membership checks are hot in the policy lookup. */
export const FINANCIAL_CATEGORIES: ReadonlySet<IntegrationCategory> = new Set<IntegrationCategory>([
  'finance',
  'payments',
  'banking',
]);

// ── Lookups ────────────────────────────────────────────────────────────────

/** True when the integration belongs to a financial category. Returns
 *  false for unknown integration IDs — callers handle the unknown case
 *  in their own context (the ingestion graph fails-closed; the chat
 *  path simply uses the default model). */
export function isFinancialIntegration(integrationId: string): boolean {
  const meta = INTEGRATION_CATALOG.find((m) => m.id === integrationId);
  if (!meta) return false;
  return FINANCIAL_CATEGORIES.has(meta.category);
}

/** The required embedding model for an integration. Pure function of
 *  the catalog entry — call it during graph construction, do not cache
 *  the result indefinitely (the catalog can grow). */
export function pickEmbeddingModel(integrationId: string): string {
  return isFinancialIntegration(integrationId) ? EMBEDDING_MODEL_FINANCE : EMBEDDING_MODEL_DEFAULT;
}

// ── Assertions (used by LangGraph guard nodes) ─────────────────────────────

export class EmbeddingPolicyViolation extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'EmbeddingPolicyViolation';
  }
}

/**
 * Hard guard for financial-integration ingestion graphs. Throws with a
 * descriptive message if the integration is financial but the model
 * does not match the policy, or if the integration is unknown.
 *
 * The Holded / TurboTax / Stripe IngestionGraphs run this as their
 * first node and route the failure to mark_failed, so the user sees
 * "ingestionStatus: failed" with the policy error in ingestionError
 * rather than a quietly-bad RAG index.
 */
export function assertFinancialEmbeddingModel(integrationId: string, model: string): void {
  const meta = INTEGRATION_CATALOG.find((m) => m.id === integrationId);
  if (!meta) {
    throw new EmbeddingPolicyViolation(
      `unknown integrationId '${integrationId}' — cannot validate embedding policy`,
    );
  }
  if (!FINANCIAL_CATEGORIES.has(meta.category)) {
    throw new EmbeddingPolicyViolation(
      `integration '${integrationId}' is category '${meta.category}', not financial — ` +
        `assertFinancialEmbeddingModel should not be called on this integration`,
    );
  }
  if (model !== EMBEDDING_MODEL_FINANCE) {
    throw new EmbeddingPolicyViolation(
      `embedding-model policy violation for '${integrationId}' (category '${meta.category}'): ` +
        `must use '${EMBEDDING_MODEL_FINANCE}' for RAG, got '${model}'. ` +
        `Per Travis 2026-05-12 directive: financial integrations MUST use voyage-finance-2.`,
    );
  }
}
