/**
 * spain-tax client — the bridge from Contra to the Spain-autónomo domain backend.
 *
 * spain-tax (/mnt/projects/dev/spain-tax) is the FalkorDB corpus + :Lever
 * optimisation engine for the Spanish autónomo use case. When a Contra tenant
 * selects Holded as their system of record, their canonical transactions are
 * mapped to :TaxpayerFact and pushed here, then the optimise graph returns the
 * write-off maximisation plan.
 *
 * HTTP surface (see spain-tax/src/spain_tax/api/main.py):
 *   GET  /healthz        — liveness
 *   POST /tenants        — provision per-tenant graph (idempotent)
 *   POST /facts/ingest   — push :TaxpayerFact[] (header X-Taxpayer-Id)
 *   POST /optimise       — run optimise_graph → ranked levers (header X-Taxpayer-Id)
 */

const BASE = process.env.SPAIN_TAX_URL ?? 'http://localhost:8088';

async function call<T = any>(
  path: string,
  opts: { method?: string; body?: unknown; taxpayerId?: string } = {},
): Promise<T> {
  const { method = 'POST', body, taxpayerId } = opts;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (taxpayerId) headers['X-Taxpayer-Id'] = taxpayerId;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) {
    throw new Error(`spain-tax ${method} ${path} → ${res.status}: ${text.slice(0, 400)}`);
  }
  return json as T;
}

export interface SpainTaxTenantProfile {
  taxpayer_id: string;
  nif?: string;
  display_name?: string;
  fiscal_residence_ccaa?: string;      // e.g. 'CAT' for Barcelona
  entity_type?: string;                // 'autonomo'
  iae_codes?: string[];
  regimen_irpf?: string;               // 'estim_directa' | 'estim_directa_simplificada'
  regimen_iva?: string;                // 'general'
  autonomo_relevance_min?: number;
}

export interface OptimiseResult {
  taxpayer_id: string;
  ranked: Array<Record<string, any>>;  // ranked levers with Δquota, EV, citations
  answer_md?: string;
  [k: string]: any;
}

export async function health(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE}/healthz`);
    return res.ok;
  } catch {
    return false;
  }
}

export async function provisionTenant(p: SpainTaxTenantProfile): Promise<any> {
  return call('/tenants', { body: p });
}

export async function ingestFacts(taxpayerId: string, facts: Record<string, any>[]): Promise<any> {
  return call('/facts/ingest', { body: facts, taxpayerId });
}

export async function optimise(
  taxpayerId: string,
  opts: { period_year: number; period_quarter?: number; audience?: string },
): Promise<OptimiseResult> {
  return call('/optimise', {
    body: { audience: 'autonomo', ...opts },
    taxpayerId,
  });
}

export const SPAIN_TAX_BASE_URL = BASE;
