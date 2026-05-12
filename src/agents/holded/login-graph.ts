/**
 * holded-login-graph — LangGraph state machine for the post-login
 * API-key extraction workflow.
 *
 * Lives DOWNSTREAM of the agentic-login dispatcher in
 * src/server/remote-browser.ts. That dispatcher handles the Browserless
 * popup, user sign-in, and isLoggedIn polling — once the user is signed
 * in, the dispatcher hands a live Playwright Page to this graph and
 * lets it walk every step required to recover or mint an API key.
 *
 * This module exists for two reasons:
 *
 *   1. Travis's standing rule "the workflows shall be LangGraph too".
 *      The procedural body of holdedExtractor.extract() is now a typed
 *      state machine with explicit fail-closed transitions and
 *      structured reason codes — matching the 12-node-commit pattern
 *      used by CAO DSS, Winin deposits, and (eventually) every other
 *      Contra workflow.
 *
 *   2. A defect-fix: the original comment at the top of
 *      src/core/agentic-login/holded.ts promised "Look for an existing
 *      API key first (avoid creating duplicates)" but the
 *      implementation always minted a new "Contra" key. The graph now
 *      has an explicit `check_existing_key` branch — if Holded already
 *      has a "Contra" key from a prior connect, we reuse it instead of
 *      stacking duplicates in the user's developer panel.
 *
 * Reason codes match the audit-log convention: 'extracted' on success,
 * a specific failure code on every refusal. The extractor surfaces the
 * code in the error message so the remote-browser status pane can show
 * the user a precise reason.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Page, Frame } from 'playwright-core';
import type { ExtractorContext } from '../../core/agentic-login/types.js';

// ─── Public input/output ───────────────────────────────────────────────────

export interface HoldedLoginGraphInput {
  page: Page;
  ctx:  ExtractorContext;
  /** Description used when minting a new key. Defaults to "Contra". */
  keyName?: string;
}

export type HoldedLoginReason =
  | 'extracted'
  | 'navigate_failed'
  | 'api_frame_not_found'
  | 'key_create_button_not_found'
  | 'key_save_failed'
  | 'key_read_from_dom_failed'
  | 'key_verification_failed';

export interface HoldedLoginGraphResult {
  outcome:    'extracted' | 'failed';
  reasonCode: HoldedLoginReason;
  reason:     string;
  /** Hex API key on success; null on every failure path. */
  apiKey:     string | null;
  /** True when the key was reused from a prior connect, false when minted. */
  reusedExistingKey: boolean;
}

// ─── Holded constants (mirrored from src/core/agentic-login/holded.ts) ─────

const HOLDED_API_KEY_CANDIDATE_URLS = [
  'https://app.holded.com/api',
  'https://app.holded.com/settings/developers/api-keys',
  'https://app.holded.com/settings/developers',
  'https://app.holded.com/control-panel/developers',
];

/** Hex API key pattern Holded surfaces in the developer panel. */
const HEX_KEY_RE = /\b[a-f0-9]{32,}\b/gi;

// ─── State ─────────────────────────────────────────────────────────────────

const LoginExtractionState = Annotation.Root({
  // Inputs (immutable per run)
  page:    Annotation<Page>(),
  ctx:     Annotation<ExtractorContext>(),
  keyName: Annotation<string>(),

  // Computed
  apiFrame:           Annotation<Frame | null>(),
  existingKey:        Annotation<string | null>(),
  extractedKey:       Annotation<string | null>(),
  reusedExistingKey:  Annotation<boolean>(),

  // Terminal
  outcome:    Annotation<'extracted' | 'failed' | null>(),
  reasonCode: Annotation<HoldedLoginReason | null>(),
  reason:     Annotation<string | null>(),
});

type State = typeof LoginExtractionState.State;

// ─── Helpers (shared with the legacy extractor — moved here so both call sites
//     use the same logic; the extractor imports them back). ───────────────

/** Detect Holded's soft-404 page (HTTP 200 + 404 body text). */
async function is404(page: Page): Promise<boolean> {
  try {
    const txt = await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '');
    return /404\b|Página no encontrada|Page not found/i.test(txt);
  } catch {
    return false;
  }
}

/** Navigate to the API-keys page, trying the known URLs then DOM-walking
 *  to a "Developer" / "Desarrolladores" link as a last resort. */
export async function navigateToApiKeysPage(page: Page, ctx: ExtractorContext): Promise<void> {
  for (const url of HOLDED_API_KEY_CANDIDATE_URLS) {
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    if (!(await is404(page))) return;
  }
  ctx.emit('navigating', 'Looking for the API keys page in Holded…');
  await page.goto('https://app.holded.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
  const link = page.locator(
    'a:has-text("API"), a:has-text("Developer"), a:has-text("Desarrolladores"), a:has-text("Desarrollador")',
  ).first();
  if (await link.isVisible({ timeout: 4_000 }).catch(() => false)) {
    await link.click();
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    if (!(await is404(page))) return;
  }
  throw new Error(
    "Could not find Holded's API keys page. Holded may have moved it again — visit Settings → API directly and report the new URL.",
  );
}

/** Pick the iframe (or main frame) that hosts the API-keys panel. */
export async function findApiFrame(page: Page): Promise<Frame> {
  const markerRe = /APIKEY|API key|Nueva API|API documentation|Documentación|Desarrolladores/i;
  for (const frame of page.frames()) {
    try {
      const has = await frame.evaluate(
        (re) => new RegExp(re, 'i').test(document.body?.innerText || ''),
        markerRe.source,
      );
      if (has) return frame;
    } catch { /* cross-origin — skip */ }
  }
  return page.mainFrame();
}

/** Poll every frame for a fresh hex key — used after Save when Holded
 *  shows the new key either in a one-shot modal or as a new table row. */
export async function waitForNewKey(page: Page, timeoutMs: number, anchor = 'contra'): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        const txt = await frame.evaluate(() => document.body?.innerText || '');
        if (!txt) continue;
        const hexes = [...txt.matchAll(HEX_KEY_RE)].map(m => ({ key: m[0], idx: m.index ?? 0 }));
        if (hexes.length === 0) continue;
        const anchorIdx = txt.toLowerCase().indexOf(anchor.toLowerCase());
        if (anchorIdx >= 0) {
          const after = hexes.find(h => h.idx > anchorIdx);
          if (after) return after.key;
        }
        return hexes[hexes.length - 1].key;
      } catch { /* skip cross-origin frame */ }
    }
    await page.waitForTimeout(500);
  }
  const frameUrls = page.frames().map(f => f.url()).filter(u => u && u !== 'about:blank');
  throw new Error(
    `Saved the new API key but couldn't read it back within ${timeoutMs / 1000}s. ` +
    `Frame URLs: ${frameUrls.join(', ') || '(none)'}.`,
  );
}

/** Scan the API-keys panel for an EXISTING key whose row mentions the
 *  given name. Returns the hex key if found, or null. This is the
 *  defect-fix: prior implementation always minted a new key. */
async function findExistingKeyByName(apiFrame: Frame, keyName: string): Promise<string | null> {
  try {
    const txt = await apiFrame.evaluate(() => document.body?.innerText || '');
    if (!txt) return null;
    const lowerName = keyName.toLowerCase();
    const lower = txt.toLowerCase();
    const anchorIdx = lower.indexOf(lowerName);
    if (anchorIdx < 0) return null;
    // Look for a hex key WITHIN ~200 chars of the anchor (Holded renders
    // the description and the key on the same row, so they're close).
    const window = txt.slice(Math.max(0, anchorIdx - 200), anchorIdx + 200);
    const m = window.match(HEX_KEY_RE);
    return m && m[0] ? m[0] : null;
  } catch {
    return null;
  }
}

// ─── Nodes ─────────────────────────────────────────────────────────────────

async function navigateToApiPage(s: State): Promise<Partial<State>> {
  try {
    s.ctx.emit('navigating', 'Opening Holded developer settings…');
    await navigateToApiKeysPage(s.page, s.ctx);
    await s.page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    // Holded mounts the panel lazily — wait a beat before probing.
    await s.page.waitForTimeout(1_500);
    return {};
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'navigate_failed',
      reason:     `Could not navigate to Holded's API-keys page: ${err?.message ?? err}`,
    };
  }
}

async function findApiFrameNode(s: State): Promise<Partial<State>> {
  try {
    const frame = await findApiFrame(s.page);
    if (!frame) {
      return {
        outcome:    'failed',
        reasonCode: 'api_frame_not_found',
        reason:     'Could not locate the API-keys frame in Holded — markers not found in any frame',
      };
    }
    return { apiFrame: frame };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'api_frame_not_found',
      reason:     `Frame discovery threw: ${err?.message ?? err}`,
    };
  }
}

async function checkExistingKey(s: State): Promise<Partial<State>> {
  if (!s.apiFrame) return {};
  const existing = await findExistingKeyByName(s.apiFrame, s.keyName);
  if (existing) {
    s.ctx.emit('reusing-key', `Reusing existing "${s.keyName}" API key — no duplicate created.`);
    return { existingKey: existing };
  }
  return {};
}

async function openCreateDialog(s: State): Promise<Partial<State>> {
  if (!s.apiFrame) {
    return {
      outcome:    'failed',
      reasonCode: 'api_frame_not_found',
      reason:     'API frame missing at create-dialog step (programmer error)',
    };
  }
  try {
    s.ctx.emit('creating-key', `Creating a new "${s.keyName}" API key…`);
    const createBtn = s.apiFrame.locator(
      [
        'button:has-text("New Api Key")',
        'button:has-text("New API Key")',
        'button:has-text("Nueva API Key")',
        'button:has-text("Nueva Api Key")',
        'button:has-text("Crear API Key")',
        'button:has-text("Crear Api Key")',
        'button:has-text("Add API")',
        '[role=button]:has-text("New Api Key")',
        '[role=button]:has-text("Nueva Api Key")',
      ].join(', '),
    ).first();
    await createBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await createBtn.click();
    return {};
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'key_create_button_not_found',
      reason:     `Could not click "New Api Key" — Holded may have renamed the button: ${err?.message ?? err}`,
    };
  }
}

async function fillNameAndSave(s: State): Promise<Partial<State>> {
  if (!s.apiFrame) {
    return {
      outcome:    'failed',
      reasonCode: 'api_frame_not_found',
      reason:     'API frame missing at fill-and-save step',
    };
  }
  try {
    const dialog = s.apiFrame.locator('[role=dialog], .modal, .dialog').first();
    await dialog.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
    const nameField = dialog.locator(
      'input[name="name"], input[name="description"], input[placeholder*="name" i], input[placeholder*="nombre" i], input[placeholder*="description" i], input[placeholder*="descripción" i]',
    ).first();
    if (await nameField.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await nameField.fill(s.keyName);
    }
    const confirm = dialog.locator(
      'button:has-text("Save"), button:has-text("Guardar"), button[type=submit]',
    ).last();
    await confirm.waitFor({ state: 'visible', timeout: 3_000 });
    await confirm.click();
    return {};
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'key_save_failed',
      reason:     `Save click failed in the new-key dialog: ${err?.message ?? err}`,
    };
  }
}

async function readNewKey(s: State): Promise<Partial<State>> {
  try {
    const newKey = await waitForNewKey(s.page, 10_000, s.keyName);
    return { extractedKey: newKey };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'key_read_from_dom_failed',
      reason:     `Couldn't read the new key from the DOM: ${err?.message ?? err}`,
    };
  }
}

async function completeSuccess(s: State): Promise<Partial<State>> {
  const key = s.existingKey ?? s.extractedKey;
  if (!key) {
    return {
      outcome:    'failed',
      reasonCode: 'key_read_from_dom_failed',
      reason:     'Reached complete_success without a key in state (programmer error)',
    };
  }
  s.ctx.emit('extracted', s.existingKey ? `Reusing existing API key — wiring up Contra…` : 'API key created — wiring up Contra…');
  return {
    outcome:           'extracted',
    reasonCode:        'extracted',
    reason:            s.existingKey ? `Reused existing "${s.keyName}" key` : `Minted new "${s.keyName}" key`,
    reusedExistingKey: Boolean(s.existingKey),
  };
}

// ─── Routers ───────────────────────────────────────────────────────────────

function continueOrAbort(next: string) {
  return (s: State) => (s.outcome === 'failed' ? END : next);
}

/** After check_existing_key: if we found one, jump straight to complete.
 *  Otherwise walk the create-and-save path. */
function afterCheckExisting(s: State): string {
  if (s.outcome === 'failed') return END;
  if (s.existingKey) return 'complete_success';
  return 'open_create_dialog';
}

/** After complete_success: success or failure both terminate. */
function afterComplete(_s: State): string {
  return END;
}

// ─── Compile + run ─────────────────────────────────────────────────────────

let compiled: ReturnType<ReturnType<typeof buildGraph>['compile']> | null = null;

function buildGraph() {
  return new StateGraph(LoginExtractionState)
    .addNode('navigate_to_api_page', navigateToApiPage)
    .addNode('find_api_frame',       findApiFrameNode)
    .addNode('check_existing_key',   checkExistingKey)
    .addNode('open_create_dialog',   openCreateDialog)
    .addNode('fill_name_and_save',   fillNameAndSave)
    .addNode('read_new_key',         readNewKey)
    .addNode('complete_success',     completeSuccess)
    .addEdge(START, 'navigate_to_api_page')
    .addConditionalEdges('navigate_to_api_page', continueOrAbort('find_api_frame'),     ['find_api_frame', END])
    .addConditionalEdges('find_api_frame',       continueOrAbort('check_existing_key'), ['check_existing_key', END])
    .addConditionalEdges('check_existing_key',   afterCheckExisting,                    ['open_create_dialog', 'complete_success', END])
    .addConditionalEdges('open_create_dialog',   continueOrAbort('fill_name_and_save'), ['fill_name_and_save', END])
    .addConditionalEdges('fill_name_and_save',   continueOrAbort('read_new_key'),       ['read_new_key', END])
    .addConditionalEdges('read_new_key',         continueOrAbort('complete_success'),   ['complete_success', END])
    .addConditionalEdges('complete_success',     afterComplete,                         [END]);
}

export async function runHoldedLoginExtractionGraph(input: HoldedLoginGraphInput): Promise<HoldedLoginGraphResult> {
  if (!compiled) compiled = buildGraph().compile();

  const initial: State = {
    page:    input.page,
    ctx:     input.ctx,
    keyName: input.keyName ?? 'Contra',

    apiFrame:          null,
    existingKey:       null,
    extractedKey:      null,
    reusedExistingKey: false,

    outcome:    null,
    reasonCode: null,
    reason:     null,
  };

  const final = await compiled.invoke(initial);

  return {
    outcome:           final.outcome === 'extracted' ? 'extracted' : 'failed',
    reasonCode:        final.reasonCode ?? 'key_read_from_dom_failed',
    reason:            final.reason     ?? 'unknown failure',
    apiKey:            final.existingKey ?? final.extractedKey ?? null,
    reusedExistingKey: Boolean(final.reusedExistingKey),
  };
}
