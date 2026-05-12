/**
 * TurboTax post-login extraction LangGraph.
 *
 * Per Travis's "workflows shall be LangGraph too" standing rule, this
 * file owns the entire post-login scraping flow as a typed state
 * machine. Same shape as src/agents/holded/login-graph.ts.
 *
 * Phase 1 of the TurboTax integration deliberately ships a minimal
 * graph: navigate to the post-login dashboard, capture the DOM, persist
 * a `tax_years_discovered` sentinel. This lets us:
 *   (a) exercise the full agentic-login + LangGraph + persistence chain
 *       end-to-end against the user's real Brave
 *   (b) capture the actual DOM Travis sees once logged in, which is
 *       what we'll use to write the real selectors for return-summary /
 *       schedule-detail extraction in Phase 2
 *
 * That's the same loop that worked for Holded: don't guess selectors,
 * inspect the live UI first, then encode.
 *
 * Phase 2 (deferred until we have a real DOM snapshot):
 *   - navigate_to_year(year) — per discovered year, open the return
 *   - extract_return_summary — AGI, total tax, refund/owed, filing
 *     status, dependents
 *   - extract_schedules — Sch C/D/E/K-1 line items
 *   - extract_current_year — in-progress return estimate
 *   - extract_withholding — W-2 YTD + 1040-ES paid
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Page, Frame } from 'playwright-core';
import type { ExtractorContext } from '../../core/agentic-login/types.js';
import { taxReturnsCol } from '../../core/db/mongo.js';
import type { TenantId } from '../../core/types/branded.js';

// ─── Result shape ──────────────────────────────────────────────────────────

export type TurbotaxLoginReason =
  | 'extracted'
  | 'navigate_failed'
  | 'dashboard_not_found'
  | 'years_not_found'
  | 'persistence_failed';

export interface TurbotaxLoginGraphInput {
  page: Page;
  ctx:  ExtractorContext;
}

export interface TurbotaxLoginGraphResult {
  outcome:      'extracted' | 'failed';
  reasonCode:   TurbotaxLoginReason;
  reason:       string;
  yearsScraped: number;
}

// ─── State ─────────────────────────────────────────────────────────────────

const ExtractionState = Annotation.Root({
  // Inputs
  page: Annotation<Page>(),
  ctx:  Annotation<ExtractorContext>(),

  // Computed
  dashboardFrame: Annotation<Frame | null>(),
  postLoginUrl:   Annotation<string>(),
  domSnapshot:    Annotation<string>(),
  yearsDiscovered: Annotation<number[]>({
    default: () => [],
    reducer: (_old, next) => next,
  }),

  // Terminal
  outcome:    Annotation<'extracted' | 'failed' | null>(),
  reasonCode: Annotation<TurbotaxLoginReason | null>(),
  reason:     Annotation<string | null>(),
});

type State = typeof ExtractionState.State;

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * TurboTax's post-login URLs vary depending on whether the user has a
 * return in progress, is shopping plans, etc. Known dashboard URLs as
 * of 2026-05-12 — try in priority order and fall back to whatever the
 * user lands on naturally if none are reachable.
 */
const TURBOTAX_DASHBOARD_URLS = [
  'https://myturbotax.intuit.com/',          // primary post-login dashboard
  'https://turbotax.intuit.com/tax-tools/',  // tax-tools hub
  'https://accounts.intuit.com/app/account', // generic Intuit account home (fallback)
];

/** True when the page looks like a TurboTax dashboard — used to ratify
 *  the post-login landing before we try to extract anything. */
async function looksLikeDashboard(page: Page): Promise<boolean> {
  // Heuristic: the body should mention "TurboTax" AND at least one of
  // return / tax year / refund. Tight enough to reject pre-auth pages,
  // loose enough to survive copy changes.
  try {
    const txt = await page.locator('body').innerText({ timeout: 3_000 }).catch(() => '');
    if (!txt) return false;
    return /turbotax/i.test(txt) && /(return|tax\s*year|refund|filing|2024|2023)/i.test(txt);
  } catch {
    return false;
  }
}

/** Try each candidate dashboard URL; return true on the first one that
 *  loads to something dashboard-shaped. */
async function navigateToDashboard(page: Page, emit: (stage: string, msg: string) => void): Promise<boolean> {
  for (const url of TURBOTAX_DASHBOARD_URLS) {
    emit('navigating', `Trying TurboTax dashboard at ${url}…`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
    // Give SPA hydration a beat — TurboTax is heavily client-rendered.
    await page.waitForTimeout(1_500);
    if (await looksLikeDashboard(page)) return true;
  }
  // Last-resort: if the user was post-auth dropped on some other Intuit
  // page, accept that as the dashboard and let extraction probe what's
  // visible. Often the case for users mid-prep on a return.
  return looksLikeDashboard(page);
}

// ─── Nodes ─────────────────────────────────────────────────────────────────

async function navigateToDashboardNode(s: State): Promise<Partial<State>> {
  try {
    const ok = await navigateToDashboard(s.page, s.ctx.emit);
    if (!ok) {
      return {
        outcome:    'failed',
        reasonCode: 'dashboard_not_found',
        reason:     `Could not reach a TurboTax dashboard from any of: ${TURBOTAX_DASHBOARD_URLS.join(', ')}. Current URL: ${s.page.url()}.`,
      };
    }
    return { postLoginUrl: s.page.url() };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'navigate_failed',
      reason:     `Dashboard navigation threw: ${err?.message ?? err}`,
    };
  }
}

/**
 * Phase-1 DOM-snapshot node. Captures the post-login DOM (truncated)
 * AND any 4-digit tokens that look like tax years, so Phase 2 can
 * write real selectors against a known surface.
 *
 * Snapshot rules:
 *   - Strip script / style nodes (no JS or CSS bytes — pollute the
 *     snapshot, leak no useful structure)
 *   - Cap at 64KB — enough to surface section headings, button labels,
 *     and the year cards, without dumping a 1MB SPA bundle
 *   - Search every frame for year markers (TurboTax loads return-prep
 *     in an iframe sometimes)
 */
async function snapshotAndDiscoverYears(s: State): Promise<Partial<State>> {
  try {
    s.ctx.emit('discovering-years', 'Looking at TurboTax dashboard structure…');

    // Years discovered = any 4-digit number in 2010–<current-year+1>
    // appearing as text on the page, across all frames. Crude but
    // effective — TurboTax surfaces year tiles like "Tax Year 2024".
    const yearMin = 2010;
    const yearMax = new Date().getUTCFullYear() + 1;
    const years   = new Set<number>();
    for (const frame of s.page.frames()) {
      try {
        const txt = await frame.evaluate(() => document.body?.innerText || '');
        for (const m of txt.matchAll(/\b(20\d{2})\b/g)) {
          const y = Number(m[1]);
          if (y >= yearMin && y <= yearMax) years.add(y);
        }
      } catch { /* cross-origin — skip */ }
    }
    const yearsDiscovered = Array.from(years).sort((a, b) => b - a);

    // 64KB DOM snapshot from the main frame, stripped of script/style.
    const domSnapshot = await s.page.evaluate(() => {
      const clone = document.body?.cloneNode(true) as HTMLElement | null;
      if (!clone) return '';
      for (const el of Array.from(clone.querySelectorAll('script, style, noscript, svg'))) el.remove();
      return clone.innerHTML.slice(0, 64 * 1024);
    });

    return { yearsDiscovered, domSnapshot };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'years_not_found',
      reason:     `Snapshot/year-discovery threw: ${err?.message ?? err}`,
    };
  }
}

async function persistSnapshot(s: State): Promise<Partial<State>> {
  try {
    s.ctx.emit('persisting', `Persisting TurboTax snapshot (${s.yearsDiscovered.length} year(s) discovered).`);
    const col = await taxReturnsCol(s.ctx.tenantId as TenantId);
    // Phase 1 row shape — one sentinel per connect. Phase 2 will write
    // one row per (tenantId, year) with the parsed return body. We
    // upsert by source so re-runs replace cleanly.
    await col.updateOne(
      { tenantId: s.ctx.tenantId, source: 'turbotax', kind: 'agentic_login_snapshot' },
      {
        $set: {
          tenantId:        s.ctx.tenantId,
          source:          'turbotax',
          kind:            'agentic_login_snapshot',
          postLoginUrl:    s.postLoginUrl,
          yearsDiscovered: s.yearsDiscovered,
          domSnapshot:     s.domSnapshot,
          scrapedAt:       new Date(),
        },
      },
      { upsert: true },
    );
    return {
      outcome:    'extracted',
      reasonCode: 'extracted',
      reason:     `Captured snapshot (${s.yearsDiscovered.length} year(s) discovered: ${s.yearsDiscovered.join(', ') || 'none'}).`,
    };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'persistence_failed',
      reason:     `Mongo persist threw: ${err?.message ?? err}`,
    };
  }
}

// ─── Routing ───────────────────────────────────────────────────────────────

function afterEachNode(s: State): typeof END | 'snapshot_and_discover' | 'persist_snapshot' {
  if (s.outcome === 'failed') return END;
  if (!s.postLoginUrl)        return 'snapshot_and_discover';   // unreachable; placeholder
  if (s.yearsDiscovered.length === 0 && !s.domSnapshot) return 'snapshot_and_discover';
  return 'persist_snapshot';
}

function buildGraph() {
  return new StateGraph(ExtractionState)
    .addNode('navigate',              navigateToDashboardNode)
    .addNode('snapshot_and_discover', snapshotAndDiscoverYears)
    .addNode('persist_snapshot',      persistSnapshot)
    .addEdge(START, 'navigate')
    .addConditionalEdges('navigate',              (s) => s.outcome === 'failed' ? END : 'snapshot_and_discover', ['snapshot_and_discover', END])
    .addConditionalEdges('snapshot_and_discover', (s) => s.outcome === 'failed' ? END : 'persist_snapshot',     ['persist_snapshot', END])
    .addConditionalEdges('persist_snapshot',      () => END,                                                    [END]);
}

let compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

export async function runTurbotaxExtractionGraph(input: TurbotaxLoginGraphInput): Promise<TurbotaxLoginGraphResult> {
  if (!compiled) compiled = buildGraph().compile();
  const initial: State = {
    page:           input.page,
    ctx:            input.ctx,
    dashboardFrame: null,
    postLoginUrl:   '',
    domSnapshot:    '',
    yearsDiscovered: [],
    outcome:    null,
    reasonCode: null,
    reason:     null,
  };
  const final = await compiled.invoke(initial);
  return {
    outcome:      final.outcome === 'extracted' ? 'extracted' : 'failed',
    reasonCode:   final.reasonCode ?? 'navigate_failed',
    reason:       final.reason     ?? 'unknown failure',
    yearsScraped: final.yearsDiscovered?.length ?? 0,
  };
}

// Used by the void-export to keep `END` import alive without TS warnings
// when other nodes are commented out during Phase 2 iteration.
void afterEachNode;
