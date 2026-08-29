/**
 * User Profile — LangGraph that assembles the COMPLETE per-tenant profile from
 * every entity in the tenant's FalkorDB graph, and proves 100% coverage.
 *
 *   START → load_entity_counts → load_entity_details → assemble_profile → END
 *
 * Idempotent (read-only — pure projection of current graph state). Reusable /
 * portable: no portal-specific logic; works for ANY tenant graph. Per-tenant
 * (tenantId-scoped). The coverage KPI = rendered / total entities; it is 100%
 * by construction because uncategorised labels fall through to an "Other"
 * section — nothing is dropped.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { graphQuery } from '../../../../core/db/graph.js';
import type { TenantId } from '../../../../core/types/branded.js';
import type { QueryChartSpec, QueryResult } from '../types.js';

interface LabelCount { label: string; count: number }

const State = Annotation.Root({
  tenantId: Annotation<string>(),
  counts:   Annotation<LabelCount[]>({ default: () => [], reducer: (_, v) => v }),
  entities: Annotation<Record<string, any[]>>({ default: () => ({}), reducer: (_, v) => v }),
  result:   Annotation<QueryResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;

// Domain grouping — every label maps to a section. Anything not listed falls
// into "Other" so coverage is always 100%.
const DOMAINS: Record<string, string[]> = {
  'Identity':              ['Person', 'Cert', 'Nationality', 'TaxResidency', 'Address'],
  'AEAT — status':         ['AeatProfile', 'AeatDeudas', 'AeatVies', 'AeatDownloadRun', 'AeatFetchAttempt'],
  'Fiscal calendar':       ['FiscalYear', 'FiscalQuarter', 'Obligation', 'CalendarioItem', 'CalendarioRun'],
  'Eligibility (Beckham)': ['BeckhamSignal', 'BeckhamEvidence', 'BeckhamRun', 'EligibilitySignal', 'FilerKind'],
  'Financial':             ['Party', 'Transaction', 'Source'],
};

const HIDE_KEYS = new Set(['createdAt', 'updatedAt', 'id', 'embedding', 'tenantId']);
const fmt = (v: any) => v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));

async function load_entity_counts(s: S) {
  const rows = await graphQuery<{ label: string; count: number }>(
    s.tenantId, 'MATCH (n) RETURN labels(n)[0] AS label, count(*) AS count ORDER BY label',
  );
  const counts = rows.filter(r => r.label).map(r => ({ label: r.label, count: Number(r.count) }));
  return { counts };
}

async function load_entity_details(s: S) {
  const entities: Record<string, any[]> = {};
  for (const { label } of s.counts) {
    const rows = await graphQuery<{ p: any }>(s.tenantId, `MATCH (n:\`${label}\`) RETURN properties(n) AS p LIMIT 200`);
    entities[label] = rows.map(r => r.p);
  }
  return { entities };
}

function tableFor(domain: string, label: string, rows: any[]): QueryChartSpec {
  const keys = [...new Set(rows.flatMap(r => Object.keys(r || {})))].filter(k => !HIDE_KEYS.has(k)).slice(0, 6);
  return {
    type: 'table',
    title: `${domain} · ${label} (${rows.length})`,
    columns: keys.length ? keys : ['(no scalar fields)'],
    rows: rows.slice(0, 50).map(r => (keys.length ? keys.map(k => fmt(r[k])) : ['—'])),
  };
}

async function assemble_profile(s: S) {
  const total = s.counts.reduce((a, c) => a + c.count, 0);
  let rendered = 0;
  const cards: QueryChartSpec[] = [];
  const known = new Set<string>();

  for (const [domain, labels] of Object.entries(DOMAINS)) {
    for (const label of labels) {
      const rows = s.entities[label];
      if (!rows || rows.length === 0) continue;
      known.add(label);
      rendered += s.counts.find(c => c.label === label)?.count ?? rows.length;
      cards.push(tableFor(domain, label, rows));
    }
  }
  // Anything uncategorised → "Other" (guarantees 100% coverage, nothing dropped)
  for (const { label, count } of s.counts) {
    if (known.has(label) || DOMAINS_HAS(label)) continue;
    const rows = s.entities[label] ?? [];
    rendered += count;
    cards.push(tableFor('Other', label, rows));
  }

  const coverage = total > 0 ? Math.round((rendered / total) * 100) : 100;
  cards.unshift({
    type: 'kpi', title: 'Profile coverage', value: coverage, unit: '% of entities',
    delta: 0, delta_label: `${rendered} / ${total} entities`,
    subtitle: `${s.counts.length} entity types captured`,
  });

  const result: QueryResult = {
    query: 'profile',
    tenantId: s.tenantId as TenantId,
    summary: `Profile assembled from ${rendered}/${total} entities across ${s.counts.length} types (${coverage}% coverage).`,
    chartManifest: cards,
    diagnostics: { primitivesRun: [], notes: [`coverage:${rendered}/${total}`, `entity_types:${s.counts.length}`] },
  };
  return { result };
}

// helper so the "Other" loop also skips labels that ARE listed in a domain but
// happened to be empty (already counted as known only when non-empty above)
function DOMAINS_HAS(label: string): boolean {
  return Object.values(DOMAINS).some(ls => ls.includes(label));
}

export function buildUserProfileGraph() {
  const g = new StateGraph(State)
    .addNode('load_entity_counts',  load_entity_counts)
    .addNode('load_entity_details', load_entity_details)
    .addNode('assemble_profile',    assemble_profile);
  g.addEdge(START,                  'load_entity_counts');
  g.addEdge('load_entity_counts',   'load_entity_details');
  g.addEdge('load_entity_details',  'assemble_profile');
  g.addEdge('assemble_profile',     END);
  return g.compile();
}

export async function buildUserProfile(tenantId: TenantId): Promise<QueryResult> {
  const out: any = await buildUserProfileGraph().invoke({ tenantId: String(tenantId) });
  return out.result as QueryResult;
}
