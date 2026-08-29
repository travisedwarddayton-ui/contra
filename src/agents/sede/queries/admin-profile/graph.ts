/**
 * Unified Spanish Admin Profile — LangGraph fulfilling expat-admin-profile.schema.json
 * (v1.0.0). Canonical model across all six systems (AEAT, DEHU, TGSS/Seg-Social,
 * DGT, Extranjería, Padrón).
 *
 *   START → load_entities → build_systems → derive_summary → assemble → END
 *
 * Layered: identity spine → DERIVED summary (keyIdentifiers, unified action queue,
 * per-system health, cross-checks) → raw per-system blocks. Every field carries a
 * trust envelope. Un-captured systems are emitted with trust:"failed" and surfaced
 * in the action queue as severity:"unknown" GAPS — never as "nothing due".
 *
 * Read-only / idempotent · per-tenant · reusable.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { graphQuery } from '../../../../core/db/graph.js';
import type { TenantId } from '../../../../core/types/branded.js';

type Trust = 'confirmed' | 'inferred' | 'unparsed' | 'failed';
const ts = (value: any, trust: Trust, source?: string, note?: string) =>
  ({ value: value ?? null, trust, ...(source ? { source } : {}), ...(note ? { note } : {}) });
const cf = (value: any, trust: Trust, source?: string) =>
  ({ value: (value ?? null), trust, ...(source ? { source } : {}) });
const numOrNull = (v: any) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));
const isNie = (nif?: string) => !!nif && /^[XYZ]/i.test(nif);
const daysUntil = (iso: string | null, now: Date) => (iso ? Math.round((new Date(iso).getTime() - now.getTime()) / 86_400_000) : null);
const blockedPH = (source: string) => ({ status: 'blocked', certAccepted: false, lastRunAt: null, fetchAttempts: [], note: `cert auth failed at one or more URLs (${source})` });

const State = Annotation.Root({
  tenantId: Annotation<string>(),
  e:        Annotation<Record<string, any[]>>({ default: () => ({}), reducer: (_, v) => v }),
  systems:  Annotation<any>({ default: () => ({}), reducer: (_, v) => v }),
  summary:  Annotation<any>({ default: () => ({}), reducer: (_, v) => v }),
  profile:  Annotation<any>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
const one = (rows?: any[]) => (rows && rows.length ? rows[0] : null);

async function load_entities(s: S) {
  const LABELS = ['Person', 'Cert', 'Nationality', 'TaxResidency', 'Address', 'AeatProfile',
    'AeatDeudas', 'AeatVies', 'Obligation', 'AeatFetchAttempt', 'AeatDownloadRun', 'Source',
    'HealthCard', 'CotizationRegime', 'Dependent', 'ResidencePermit', 'Empadronamiento'];
  const e: Record<string, any[]> = {};
  for (const label of LABELS) {
    const rows = await graphQuery<{ p: any }>(s.tenantId, `MATCH (n:\`${label}\`) RETURN properties(n) AS p LIMIT 200`);
    e[label] = rows.map(r => r.p);
  }
  return { e };
}

function build_systems(s: S) {
  const e = s.e;
  const aeatP = one(e.AeatProfile) ?? {}, deudas = one(e.AeatDeudas) ?? {}, vies = one(e.AeatVies) ?? {};
  const run = one(e.AeatDownloadRun) ?? {};
  const biz = (e.Address ?? []).find(a => a.kind === 'business') ?? null;
  const obls = (e.Obligation ?? []).slice().sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
  const nextObl = obls[0] ?? null;

  const attempts = (e.AeatFetchAttempt ?? []).map((a: any) => ({
    endpointId: a.endpointId, httpStatus: a.status ?? null, ok: !!a.ok, certAccepted: !!a.certAccepted, parsed: !!a.parsed,
  }));
  const aeatPH = {
    status: attempts.length ? (attempts.some(a => a.parsed) ? 'partial' : 'partial') : 'not_attempted',
    certAccepted: run.certAccepted ?? attempts.some(a => a.certAccepted),
    lastRunAt: run.computedAt ?? null,
    fetchAttempts: attempts,
    note: `${attempts.filter(a => a.parsed).length}/${attempts.length} endpoints parsed`,
  };

  // Per-system auth status, read from the Source nodes the login graphs recorded.
  //   ok=true  → cert authenticated (partial: data behind JS, extraction pending)
  //   ok=false → blocked (auth/fetch failed)
  const srcRows = e.Source ?? [];
  const authOf = (kinds: string[]): { status: string; certAccepted: boolean | null; trust: Trust; note: string } => {
    const rows = srcRows.filter((s: any) => kinds.includes(s.kind));
    if (!rows.length) return { status: 'not_attempted', certAccepted: null, trust: 'failed', note: 'source not attempted' };
    if (rows.some((s: any) => s.ok === true)) return { status: 'partial', certAccepted: true, trust: 'unparsed', note: 'cert authenticated; data behind JS-rendered pages — extraction pending' };
    return { status: 'blocked', certAccepted: false, trust: 'failed', note: rows[0].error ?? 'cert auth failed at one or more URLs' };
  };
  const phOf = (a: any) => ({ status: a.status, certAccepted: a.certAccepted, lastRunAt: null, fetchAttempts: [], note: a.note });
  const A = { dehu: authOf(['dehu']), seg: authOf(['seg-social']), dgt: authOf(['dgt']), ext: authOf(['extranjeria']), pad: authOf(['ajuntament', 'padron']) };

  const cot = one(e.CotizationRegime); const health = one(e.HealthCard);
  const permit = one(e.ResidencePermit); const padr = one(e.Empadronamiento);

  const systems = {
    aeat: {
      detailRef: 'aeat-fiscal-profile.schema.json',
      taxRegime: ts(aeatP.taxRegime ?? null, aeatP.taxRegime ? 'confirmed' : 'unparsed', 'aeat'),
      nextObligation: nextObl
        ? { code: nextObl.code ?? null, dueDate: nextObl.dueDate ?? null, status: nextObl.status ?? 'pending', trust: 'confirmed', source: 'aeat' }
        : { code: null, dueDate: null, status: null, trust: 'unparsed', source: 'aeat' },
      debt: { alCorriente: deudas.clean ?? null, totalDebtEur: numOrNull(deudas.totalDebtEur), hasAplazamiento: deudas.hasAplazamiento ?? null, trust: 'inferred', source: 'aeat' },
      viesActive: { value: vies.active ?? null, trust: vies.active === undefined ? 'unparsed' : 'confirmed', source: 'aeat' },
      unreadNotifications: cf(null, 'unparsed', 'aeat'),
      openExpedientes: cf(null, 'unparsed', 'aeat'),
      fiscalAddress: biz
        ? { street: biz.street, city: biz.city, postal: biz.postal, province: biz.province, country: biz.country ?? 'ES', trust: 'confirmed', source: 'aeat' }
        : { trust: 'unparsed', source: 'aeat' },
      pipelineHealth: aeatPH,
    },
    dehu: {
      detailRef: null,
      unreadNotifications: cf(null, A.dehu.trust, 'dehu'),
      oldestUnreadDate: { value: null, trust: A.dehu.trust, source: 'dehu' },
      lastCheckedAt: null,
      pipelineHealth: phOf(A.dehu),
    },
    segSocial: {
      detailRef: null,
      nuss: ts(cot?.nuss ?? health?.nuss ?? null, (cot?.nuss || health?.nuss) ? 'confirmed' : A.seg.trust, 'tgss'),
      retaStatus: ts(cot?.kind ?? null, cot ? 'confirmed' : A.seg.trust, 'tgss'),
      cuotaMensualEur: { value: numOrNull(cot?.monthlyEur), trust: cot?.monthlyEur != null ? 'confirmed' : A.seg.trust, source: 'tgss' },
      alCorriente: { value: null, trust: A.seg.trust, source: 'tgss' },
      healthcareEntitlement: ts(health?.status ?? null, health ? 'confirmed' : A.seg.trust, 'catsalut'),
      healthCardValidUntil: { value: null, regionalSystem: health?.region ?? null, trust: A.seg.trust, source: 'catsalut' },
      pipelineHealth: (cot || health) ? { status: 'ok', certAccepted: true, lastRunAt: null, fetchAttempts: [], note: 'data captured' } : phOf(A.seg),
    },
    dgt: {
      detailRef: null,
      drivingLicense: { number: null, categories: [], validUntil: null, trust: A.dgt.trust, source: 'dgt' },
      pointsBalance: cf(null, A.dgt.trust, 'dgt'),
      vehicles: [],
      pendingFines: { count: null, totalEur: null, earliestDeadline: null, trust: A.dgt.trust, source: 'dgt' },
      pipelineHealth: phOf(A.dgt),
    },
    extranjeria: {
      detailRef: null,
      permitType: ts(permit?.kind ?? null, permit ? 'confirmed' : A.ext.trust, 'extranjeria'),
      authorizationStatus: ts(null, A.ext.trust, 'extranjeria'),
      authorizationValidUntil: { value: permit?.expires ?? null, trust: permit?.expires ? 'confirmed' : A.ext.trust, source: 'extranjeria' },
      tieCardExpiry: { value: null, trust: 'failed', source: 'policia-nacional', note: 'Physical TIE card expiry lives on the Policía Nacional portal, separate from the authorisation — not captured.' },
      openExpedientes: cf(null, A.ext.trust, 'extranjeria'),
      pipelineHealth: phOf(A.ext),
    },
    padron: {
      detailRef: null,
      municipality: ts(padr?.city ?? null, padr ? 'confirmed' : A.pad.trust, 'padron'),
      registeredAddress: { trust: A.pad.trust, source: 'padron' },
      empadronamientoStatus: ts(null, A.pad.trust, 'padron'),
      lastRegistrationDate: { value: null, renewalDueDate: null, trust: A.pad.trust, source: 'padron' },
      householdSize: cf(null, A.pad.trust, 'padron'),
      pipelineHealth: phOf(A.pad),
    },
  };
  return { systems };
}

function derive_summary(s: S) {
  const now = new Date();
  const sys = s.systems;
  const e = s.e;
  const person = one(e.Person) ?? {}, cert = one(e.Cert) ?? {};
  const nif = person.nif ?? cert.subjectNif ?? null;

  const keyIdentifiers = {
    nif: ts(nif, nif ? 'confirmed' : 'failed', 'cert'),
    nuss: sys.segSocial.nuss,
    tieNumber: ts(null, 'failed', 'policia-nacional'),
    drivingLicenseNumber: ts(null, 'failed', 'dgt'),
    healthCardCip: ts(null, 'failed', 'catsalut'),
    padronMunicipality: sys.padron.municipality,
  };

  // ── unified action queue ───────────────────────────────────────────────────
  const items: any[] = [];
  // AEAT obligations (confirmed)
  for (const o of (e.Obligation ?? [])) {
    items.push({ id: `aeat-${o.code}`, system: 'aeat', kind: 'filing', title: o.title ?? `Modelo ${o.code}`,
      dueDate: o.dueDate ?? null, daysUntil: daysUntil(o.dueDate ?? null, now), severity: o.severity ?? 'info',
      status: o.status ?? 'pending', trust: 'confirmed', source: 'aeat' });
  }
  // Certificate expiry (authSpine)
  if (cert.notAfter) {
    const d = daysUntil(cert.notAfter, now);
    items.push({ id: 'authspine-cert-expiry', system: 'authSpine', kind: 'document_expiry', title: 'Digital certificate (FNMT) expires',
      dueDate: cert.notAfter.slice(0, 10), daysUntil: d, severity: d! < 30 ? 'critical' : d! < 90 ? 'warn' : 'info',
      status: 'pending', trust: 'confirmed', source: 'cert' });
  }
  // GAPS — un-captured systems surfaced as known-important unknowns
  const gap = (id: string, system: string, kind: string, label: string, ph: any) =>
    ({ id, system, kind, title: `${label} — ${ph.status === 'partial' ? 'cert authenticates, data extraction pending' : 'not captured'}`,
       dueDate: null, daysUntil: null, severity: 'unknown', status: 'unknown',
       trust: ph.status === 'partial' ? 'unparsed' : 'failed', source: system === 'segSocial' ? 'tgss' : system, note: ph.note });
  if (sys.dehu.pipelineHealth.status !== 'ok')        items.push(gap('gap-dehu', 'dehu', 'notification', 'Unread legal notifications UNKNOWN', sys.dehu.pipelineHealth));
  if (sys.extranjeria.pipelineHealth.status !== 'ok') items.push(gap('gap-extranjeria', 'extranjeria', 'document_expiry', 'Residence authorisation / TIE expiry UNKNOWN', sys.extranjeria.pipelineHealth));
  if (sys.segSocial.pipelineHealth.status !== 'ok')   items.push(gap('gap-segsocial', 'segSocial', 'debt', 'Social-security cuota / al corriente UNKNOWN', sys.segSocial.pipelineHealth));
  if (sys.dgt.pipelineHealth.status !== 'ok')         items.push(gap('gap-dgt', 'dgt', 'renewal', 'Driving licence / points / fines UNKNOWN', sys.dgt.pipelineHealth));
  if (sys.padron.pipelineHealth.status !== 'ok')      items.push(gap('gap-padron', 'padron', 'renewal', 'Padrón renewal status UNKNOWN', sys.padron.pipelineHealth));

  const sevRank: Record<string, number> = { critical: 0, warn: 1, unknown: 2, info: 3 };
  items.sort((a, b) => (sevRank[a.severity] - sevRank[b.severity]) || ((a.daysUntil ?? 1e9) - (b.daysUntil ?? 1e9)));

  // ── per-system health roll-up ──────────────────────────────────────────────
  const ph = (block: any) => block.pipelineHealth;
  const aeatAttempts = ph(sys.aeat).fetchAttempts;
  const systemStatus = [
    { system: 'aeat', status: ph(sys.aeat).status, certAccepted: ph(sys.aeat).certAccepted,
      endpointsAttempted: aeatAttempts.length, endpointsParsed: aeatAttempts.filter((a: any) => a.parsed).length,
      parsedRatio: aeatAttempts.length ? +(aeatAttempts.filter((a: any) => a.parsed).length / aeatAttempts.length).toFixed(3) : null,
      lastRunAt: ph(sys.aeat).lastRunAt, note: ph(sys.aeat).note },
    ...(['dehu', 'segSocial', 'dgt', 'extranjeria', 'padron'] as const).map(k => ({
      system: k, status: ph(sys[k]).status, certAccepted: ph(sys[k]).certAccepted,
      endpointsAttempted: null, endpointsParsed: null, parsedRatio: null, lastRunAt: ph(sys[k]).lastRunAt ?? null, note: ph(sys[k]).note,
    })),
  ];

  // ── cross-system consistency checks ────────────────────────────────────────
  const crossChecks = [
    { check: 'nif_consistency', status: 'unverifiable',
      detail: 'NIF confirmed only at AEAT; the other five systems were not captured, so a cross-system NIF match cannot be verified.',
      systemsInvolved: ['aeat'] },
    { check: 'address_consistency', status: 'unverifiable',
      detail: 'Fiscal address known (AEAT census); padrón and Extranjería addresses not captured, so address drift cannot be checked.',
      systemsInvolved: ['aeat'] },
  ];

  return { summary: { keyIdentifiers, actionItems: items, systemStatus, crossChecks } };
}

function assemble(s: S) {
  const now = new Date();
  const e = s.e;
  const person = one(e.Person) ?? {}, cert = one(e.Cert) ?? {}, nat = one(e.Nationality) ?? {}, resid = one(e.TaxResidency) ?? {};
  const nif = person.nif ?? cert.subjectNif ?? null;
  const nie = isNie(nif);
  const dRem = cert.notAfter ? daysUntil(cert.notAfter, now) : null;

  const profile = {
    meta: {
      schemaVersion: '1.0.0',
      generatedAt: now.toISOString(),
      subjectId: s.tenantId,
      authSpine: { certSerial: cert.serial ?? null, issuerCN: cert.issuerCN ?? null, notAfter: cert.notAfter ?? null, daysRemaining: dRem },
    },
    identity: {
      nif: ts(nif, nif ? 'confirmed' : 'failed', 'cert', nie ? `${String(nif)[0].toUpperCase()}-prefix => NIE (foreign resident).` : undefined),
      idType: nif ? (nie ? 'NIE' : 'DNI') : 'unknown',
      fullName: ts(person.fullName ?? null, person.fullName ? 'confirmed' : 'unparsed', 'aeat'),
      nationality: ts(nat.country ?? null, nat.country ? 'confirmed' : 'unparsed', 'cert'),
      taxResidencyCountry: ts(resid.country ?? null, 'inferred', 'inferred', 'Inferred from AEAT census; residency start date not yet confirmed (Modelo 030).'),
      birthDate: ts(null, 'unparsed', 'aeat'),
    },
    summary: s.summary,
    systems: s.systems,
  };
  return { profile };
}

export function buildExpatAdminProfileGraph() {
  const g = new StateGraph(State)
    .addNode('load_entities',  load_entities)
    .addNode('build_systems',  build_systems)
    .addNode('derive_summary', derive_summary)
    .addNode('assemble',       assemble);
  g.addEdge(START,             'load_entities');
  g.addEdge('load_entities',   'build_systems');
  g.addEdge('build_systems',   'derive_summary');
  g.addEdge('derive_summary',  'assemble');
  g.addEdge('assemble',        END);
  return g.compile();
}

export async function buildExpatAdminProfile(tenantId: TenantId): Promise<any> {
  const out: any = await buildExpatAdminProfileGraph().invoke({ tenantId: String(tenantId) });
  return out.profile;
}
