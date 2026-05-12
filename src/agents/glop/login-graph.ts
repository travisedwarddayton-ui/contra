/**
 * Glop login-extraction LangGraph (vision-driven).
 *
 * Travis 2026-05-12: Glop publishes no documented self-service API
 * panel, so we cannot pre-write selectors. The user lands in MiGlop
 * after login; this graph asks Claude vision to locate the
 * Settings → API path and clicks through it, capturing the resulting
 * Client ID + Secret Key if a panel exists. If no API path exists in
 * MiGlop, the graph fails-closed with a clear reasonCode that the
 * caller can use to switch on the dashboard-scrape ingest path.
 *
 * Shape — every node fails-closed; first vision miss routes to the
 * fail terminus rather than guessing.
 *
 *   START
 *     → wait_for_settled          (network idle after login redirect)
 *     → vision_find_settings      (locate Settings / Configuración nav)
 *     → click_settings
 *     → wait_for_settled
 *     → vision_find_api_panel     (locate API / Integraciones / Desarrollador item)
 *     → click_api_panel
 *     → wait_for_settled
 *     → vision_find_credentials   (read Client ID + Secret Key directly,
 *                                  OR locate "Create new" if not visible)
 *     → conditional:
 *          credentials_visible    → return {clientId, clientSecret}
 *          create_button_visible  → click_create → re-read credentials
 *          neither                → mark_failed (reasonCode='no_api_panel_in_miglop')
 *     END
 *
 * Same `AgenticLoginExtractor` contract as Holded — the extractor
 * adapter in src/core/agentic-login/glop.ts calls runGlopLoginExtractionGraph
 * and returns { clientId, clientSecret } or throws.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Page } from 'playwright-core';
import { scanPage, clickVisionTarget, readRegion } from '../vision/scan-page.js';

export type GlopExtractionOutcome =
  | 'extracted'
  | 'no_api_panel_in_miglop'  // navigation succeeded but no creds / no create button
  | 'navigation_failed'        // vision could not find Settings or API link
  | 'extraction_unreadable';   // credentials region didn't yield usable text

export interface GlopExtractionResult {
  outcome:       GlopExtractionOutcome;
  clientId?:     string;
  clientSecret?: string;
  reasonCode?:   string;
  reason?:       string;
}

const State = Annotation.Root({
  page:          Annotation<Page>,
  // Terminal markers
  failed:        Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  reasonCode:    Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  reason:        Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  // Extracted credentials
  clientId:      Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  clientSecret:  Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  // Vision-pass intermediate carry — last hint observed, used for logging
  // and so the conditional-edge function can branch on the credentials
  // sub-state without re-running vision.
  credentialsVisible: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  createButtonVisible: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

type S = typeof State.State;

const SETTLE_MS = 1500;

async function waitForSettled(s: S): Promise<Partial<S>> {
  try { await s.page.waitForLoadState('networkidle', { timeout: 10_000 }); }
  catch { /* networkidle can never fire on apps with long-poll — fall through */ }
  await s.page.waitForTimeout(SETTLE_MS);
  return {};
}

async function visionFindSettingsNode(s: S): Promise<Partial<S>> {
  const hint = await scanPage(s.page, {
    description:
      'The link or menu item that opens the user account Settings / Configuración / Ajustes panel. ' +
      'In MiGlop this is usually in the top-right header (user avatar dropdown) or in the left sidebar.',
    context: 'We are logged into MiGlop (app.glop.es). We need to reach the developer / API key panel which sits inside Settings.',
  });
  if (!hint.found) {
    return { failed: true, reasonCode: 'navigation_failed', reason: `Settings not visible: ${hint.reasoning}` };
  }
  console.log(`[glop-login] vision: settings = "${hint.label}" — ${hint.reasoning}`);
  try { await clickVisionTarget(s.page, hint); } catch (err: any) {
    return { failed: true, reasonCode: 'navigation_failed', reason: `click settings failed: ${err?.message ?? err}` };
  }
  return {};
}

async function visionFindApiPanelNode(s: S): Promise<Partial<S>> {
  const hint = await scanPage(s.page, {
    description:
      'A link, menu item, or tab that opens API keys / Desarrollador / Developer / Integraciones / Integrations. ' +
      'Often in a secondary navigation inside Settings.',
    context: 'We are on the MiGlop Settings page and need to reach the API credentials panel.',
  });
  if (!hint.found) {
    return { failed: true, reasonCode: 'no_api_panel_in_miglop', reason: `no API panel in MiGlop settings: ${hint.reasoning}` };
  }
  console.log(`[glop-login] vision: api panel = "${hint.label}" — ${hint.reasoning}`);
  try { await clickVisionTarget(s.page, hint); } catch (err: any) {
    return { failed: true, reasonCode: 'navigation_failed', reason: `click api panel failed: ${err?.message ?? err}` };
  }
  return {};
}

async function visionFindCredentialsNode(s: S): Promise<Partial<S>> {
  // Two-shot vision: first ask whether credentials are visible.
  const credCheck = await scanPage(s.page, {
    description:
      'The displayed Client ID / Clave de usuario value OR the displayed Secret Key / Contraseña value. ' +
      'Either an opaque token shown as text, or a "show / mostrar" eye-icon next to a masked input.',
    context: 'Reading existing API credentials directly off the panel, if shown.',
  });
  if (credCheck.found) {
    return { credentialsVisible: true };
  }
  // If not visible, check whether there's a "Create new" / "Generar" button.
  const createCheck = await scanPage(s.page, {
    description:
      'A button labelled "Create new" / "Generar" / "Nueva clave" / "Crear" — anything that mints a fresh API credential pair.',
    context: 'No credentials currently shown; check if we can mint a new pair.',
  });
  if (createCheck.found) {
    try { await clickVisionTarget(s.page, createCheck); } catch (err: any) {
      return { failed: true, reasonCode: 'navigation_failed', reason: `click create failed: ${err?.message ?? err}` };
    }
    return { createButtonVisible: true };
  }
  return {
    failed: true,
    reasonCode: 'no_api_panel_in_miglop',
    reason: 'panel reached but neither credentials nor create-button visible — Glop does not self-serve API keys',
  };
}

async function readCredentialsNode(s: S): Promise<Partial<S>> {
  // Give Glop a moment if a create just fired
  if (s.createButtonVisible) await s.page.waitForTimeout(SETTLE_MS);
  const clientId     = await readRegion(s.page, 'Read the Client ID / Clave de usuario value displayed on the page. Output ONLY the value.');
  const clientSecret = await readRegion(s.page, 'Read the Secret Key / Contraseña / Client Secret value displayed on the page. Output ONLY the value.');
  if (clientId === 'NOT_VISIBLE' || clientSecret === 'NOT_VISIBLE' || !clientId || !clientSecret) {
    return {
      failed: true,
      reasonCode: 'extraction_unreadable',
      reason: `vision could not read both credentials (id="${clientId}", secret="${clientSecret}")`,
    };
  }
  return { clientId, clientSecret };
}

const stopIfFailed = (next: string) => (s: S) => (s.failed ? 'mark_failed' : next);

async function markFailedNode(_s: S): Promise<Partial<S>> { return {}; }

export function buildGlopLoginGraph() {
  return new StateGraph(State)
    .addNode('wait_for_settled_a',    waitForSettled)
    .addNode('vision_find_settings',  visionFindSettingsNode)
    .addNode('wait_for_settled_b',    waitForSettled)
    .addNode('vision_find_api_panel', visionFindApiPanelNode)
    .addNode('wait_for_settled_c',    waitForSettled)
    .addNode('vision_find_credentials', visionFindCredentialsNode)
    .addNode('read_credentials',      readCredentialsNode)
    .addNode('mark_failed',           markFailedNode)
    .addEdge(START, 'wait_for_settled_a')
    .addEdge('wait_for_settled_a', 'vision_find_settings')
    .addConditionalEdges('vision_find_settings',     stopIfFailed('wait_for_settled_b'),    ['wait_for_settled_b',    'mark_failed'])
    .addEdge('wait_for_settled_b', 'vision_find_api_panel')
    .addConditionalEdges('vision_find_api_panel',    stopIfFailed('wait_for_settled_c'),    ['wait_for_settled_c',    'mark_failed'])
    .addEdge('wait_for_settled_c', 'vision_find_credentials')
    .addConditionalEdges('vision_find_credentials',  stopIfFailed('read_credentials'),      ['read_credentials',      'mark_failed'])
    .addConditionalEdges('read_credentials',         stopIfFailed(END),                     [END,                     'mark_failed'])
    .addEdge('mark_failed', END);
}

let compiled: ReturnType<ReturnType<typeof buildGlopLoginGraph>['compile']> | null = null;

export async function runGlopLoginExtractionGraph(opts: { page: Page }): Promise<GlopExtractionResult> {
  if (!compiled) compiled = buildGlopLoginGraph().compile();
  const result = await compiled.invoke({ page: opts.page } as S) as S;
  if (result.failed) {
    return {
      outcome:    (result.reasonCode as GlopExtractionOutcome) || 'navigation_failed',
      reasonCode: result.reasonCode,
      reason:     result.reason,
    };
  }
  if (!result.clientId || !result.clientSecret) {
    return {
      outcome:    'extraction_unreadable',
      reasonCode: 'extraction_unreadable',
      reason:     'graph completed without setting credentials',
    };
  }
  return {
    outcome:      'extracted',
    clientId:     result.clientId,
    clientSecret: result.clientSecret,
  };
}
