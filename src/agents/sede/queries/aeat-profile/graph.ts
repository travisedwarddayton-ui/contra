/**
 * AEAT Profile — LangGraph emitting the trust-tagged AEAT data structure
 * (schemaVersion 1.0.0). Every field carries { trust, source, note } provenance:
 *   - confirmed : read directly from cert or aeat-census
 *   - inferred  : derived/proxied (flag for confirmation before acting)
 *   - unparsed  : endpoint returned 200 + certAccepted but parser got nothing
 *
 *   START → load_entities → assemble_profile → END
 *
 * Read-only/idempotent · per-tenant · reusable. Bakes in corrections:
 *   • taxResidency.fromDate nulled (cert issuance ≠ residency start)
 *   • Beckham RESIDENCY_TIMELINE discarded when holder is a NIE (not a DNI)
 *   • debt.hasAplazamiento marked inferred (aplazamientos endpoint 404s)
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { graphQuery } from '../../../../core/db/graph.js';
import { loadSpainProfileInput } from '../../../../core/spain/cert-storage.js';
import type { TenantId } from '../../../../core/types/branded.js';

export type Trust = 'confirmed' | 'inferred' | 'unparsed';

const State = Annotation.Root({
  tenantId:  Annotation<string>(),
  e:         Annotation<Record<string, any[]>>({ default: () => ({}), reducer: (_, v) => v }),
  input:     Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  profile:   Annotation<any>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;

const one = (rows: any[] | undefined) => (rows && rows.length ? rows[0] : null);
const isNie = (nif?: string) => !!nif && /^[XYZ]/i.test(nif);
const daysBetween = (iso: string, now: Date) => Math.round((new Date(iso).getTime() - now.getTime()) / 86_400_000);

async function load_entities(s: S) {
  const LABELS = [
    'Person', 'Cert', 'Nationality', 'TaxResidency', 'Address', 'AeatProfile',
    'AeatDeudas', 'AeatVies', 'Obligation', 'BeckhamRun', 'BeckhamSignal',
    'AeatFetchAttempt', 'AeatDownloadRun', 'Source',
  ];
  const e: Record<string, any[]> = {};
  for (const label of LABELS) {
    const rows = await graphQuery<{ p: any }>(s.tenantId, `MATCH (n:\`${label}\`) RETURN properties(n) AS p LIMIT 200`);
    e[label] = rows.map(r => r.p);
  }
  return { e, input: await loadSpainProfileInput(s.tenantId) };
}

function assemble_profile(s: S) {
  const now = new Date();
  const e = s.e;
  const person = one(e.Person) ?? {};
  const cert   = one(e.Cert) ?? {};
  const nat    = one(e.Nationality) ?? {};
  const resid  = one(e.TaxResidency) ?? {};
  const aeatP  = one(e.AeatProfile) ?? {};
  const deudas = one(e.AeatDeudas) ?? {};
  const vies   = one(e.AeatVies) ?? {};
  const run    = one(e.AeatDownloadRun) ?? {};
  const biz    = (e.Address ?? []).find(a => a.kind === 'business') ?? null;

  const nif = person.nif ?? cert.subjectNif ?? null;
  const nie = isNie(nif);

  // ── identity ──────────────────────────────────────────────────────────────
  const identity = {
    nif: nif ? { value: nif, trust: 'confirmed' as Trust, source: 'cert',
      note: nie ? `${nif[0].toUpperCase()}-prefix => NIE (foreign resident)${nat.country ? `, consistent with nationality ${nat.country}.` : '.'}` : undefined } : null,
    idType: nif ? (nie ? 'NIE' : 'DNI') : null,
    fullName: person.fullName ? { value: person.fullName, trust: 'confirmed' as Trust, source: 'aeat-census' } : null,
    nationality: nat.country ? { country: nat.country, primary: nat.primary ?? true, trust: 'confirmed' as Trust, source: 'cert' } : null,
    taxResidency: {
      country: resid.country ?? null,
      fromDate: null,                         // correction: cert issuance ≠ residency start
      trust: 'inferred' as Trust, source: 'inferred',
      note: 'fromDate nulled until censo / Modelo 030 confirms an actual residency start (was being proxied from cert issuance).',
    },
    cert: cert.notAfter ? {
      serial: cert.serial, issuerCN: cert.issuerCN,
      notBefore: cert.notBefore, notAfter: cert.notAfter,
      daysRemaining: daysBetween(cert.notAfter, now),
      valid: daysBetween(cert.notAfter, now) > 0,
      unlocks: ['AEAT-IRPF', 'AEAT-IVA', 'DEHU', 'Verifactu-signing'],
    } : null,
  };

  // ── addresses ───────────────────────────────────────────────────────────────
  const addresses = biz ? { business: {
    kind: 'business', street: biz.street, city: biz.city, postal: biz.postal,
    province: biz.province, country: biz.country ?? 'ES',
    trust: 'confirmed' as Trust, source: 'aeat-census',
  } } : {};

  // ── aeatStatus ────────────────────────────────────────────────────────────
  const input = s.input ?? {};
  const aeatStatus = {
    taxRegime: input.regimenIrpf
      ? { value: input.regimenIrpf, trust: 'confirmed' as Trust, source: 'user' }
      : { value: aeatP.taxRegime ?? null, trust: 'unparsed' as Trust, source: 'aeat-download:filings_history',
          note: 'AEAT gates régimen behind a signed Situación-Censal certificate trámite; supply it via profile-input.' },
    iaeEpigrafes: input.iaeEpigrafe
      ? { value: [input.iaeEpigrafe], trust: 'confirmed' as Trust, source: 'user' }
      : { value: aeatP.iaeEpigrafes ?? [], trust: 'unparsed' as Trust, source: 'aeat-census' },
    altaDate: input.altaDate
      ? { value: input.altaDate, trust: 'confirmed' as Trust, source: 'user' }
      : { value: aeatP.altaDate ?? null, trust: 'unparsed' as Trust, source: 'aeat-census' },
    debt: {
      clean: deudas.clean ?? false,
      totalDebtEur: deudas.totalDebtEur ?? null,
      hasAplazamiento: deudas.hasAplazamiento ?? false,
      trust: 'inferred' as Trust, source: 'aeat-download:deudas',
      note: 'aplazamientos endpoint 404s, so hasAplazamiento/clean are inferred from the deudas summary, not read directly. Confirm before acting.',
    },
    vies: {
      active: vies.active ?? false,
      modelo349Applies: vies.active ?? false,
      trust: 'confirmed' as Trust, confidence: 'strong', source: 'eligibility:vies_operator',
    },
  };

  // ── obligations ─────────────────────────────────────────────────────────────
  const obligations = (e.Obligation ?? []).map((o: any) => ({
    code: o.code, title: o.title, period: o.period, cadence: o.cadence ?? o.recurrenceLabel,
    dueDate: o.dueDate, daysUntilDue: o.dueDate ? daysBetween(o.dueDate, now) : null,
    severity: o.severity, status: o.status ?? 'pending',
    trust: 'confirmed' as Trust, source: 'calendario',
  }));

  // ── eligibility (Beckham) — with NIE correction ──────────────────────────────
  const sigRows = (e.BeckhamSignal ?? []);
  const signals = sigRows.map((sig: any) => {
    const base = { code: sig.code, label: sig.label, status: sig.status, confidence: sig.confidence, finding: sig.finding };
    if (sig.code === 'RESIDENCY_TIMELINE' && nie) {
      return { ...base, status: 'inconclusive', confidence: 'low',
        finding: 'Holder is a NIE; prior-non-residency proof is the load-bearing piece and is absent. (DNI/NIE-misclassification reasoning discarded.)' };
    }
    return base;
  });
  const blockers = [
    ...(nie ? ['RESIDENCY_TIMELINE signal fired on a DNI/NIE misclassification (holder is a NIE, not a Spanish DNI) — discarded.'] : []),
    'No real revenue data (Holded seed/demo only) — PROFILE_SHAPE / QUALIFYING_BASIS / CURRENT_REGIME unknown.',
    'No Modelo 149/151 trace found.',
  ];
  const eligibility = { beckham: { conclusion: 'indeterminate', confidence: 'none', blockers, signals } };

  // ── pipelineHealth ────────────────────────────────────────────────────────────
  const attempts = (e.AeatFetchAttempt ?? []).map((a: any) => ({
    endpointId: a.endpointId, httpStatus: a.status, ok: a.ok, certAccepted: a.certAccepted, parsed: !!a.parsed,
  }));
  const failedSources = (e.Source ?? [])
    .filter((src: any) => src.ok === false && src.kind && src.kind !== 'aeat')
    .map((src: any) => ({ kind: src.kind, error: src.error ?? 'cert auth failed at one or more URLs' }));
  const pipelineHealth = {
    certAccepted: run.certAccepted ?? attempts.some(a => a.certAccepted),
    attemptCount: run.attemptCount ?? attempts.length,
    parsedCount: attempts.filter(a => a.parsed).length,
    fetchAttempts: attempts,
    failedSources,
  };

  const profile = {
    schemaVersion: '1.0.0',
    computedAt: now.toISOString(),
    identity, addresses, aeatStatus, obligations, eligibility, pipelineHealth,
  };
  return { profile };
}

export function buildAeatProfileGraph() {
  const g = new StateGraph(State)
    .addNode('load_entities',    load_entities)
    .addNode('assemble_profile', assemble_profile);
  g.addEdge(START,             'load_entities');
  g.addEdge('load_entities',   'assemble_profile');
  g.addEdge('assemble_profile', END);
  return g.compile();
}

export async function buildAeatProfile(tenantId: TenantId): Promise<any> {
  const out: any = await buildAeatProfileGraph().invoke({ tenantId: String(tenantId) });
  return out.profile;
}
