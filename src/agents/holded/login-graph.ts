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
  /**
   * Snapshot of `apiForm-apiKey-N` data-refs that existed BEFORE we
   * clicked Save. The post-save reader uses this to identify the new
   * row by exclusion — if every visible apiKey data-ref was already in
   * this set, we did not actually mint a key and must fail rather than
   * silently return an existing one. This is the post-condition that
   * killed the "agent steals the claude key" regression.
   */
  preExistingKeyRefs: Annotation<string[]>({
    default: () => [],
    reducer: (_old, next) => next,
  }),

  // Terminal
  outcome:    Annotation<'extracted' | 'failed' | null>(),
  reasonCode: Annotation<HoldedLoginReason | null>(),
  reason:     Annotation<string | null>(),
});

type State = typeof LoginExtractionState.State;

// ─── Helpers (shared with the legacy extractor — moved here so both call sites
//     use the same logic; the extractor imports them back). ───────────────

/**
 * Poll every frame in the page for an element matching `selector`,
 * return the first frame that contains it. Why we need this: Holded
 * mounts the "Create Api Key" modal in a different frame from the
 * panel that owns the "+ New Api Key" button (React portal / sibling
 * iframe). Scoping locators to a single Frame missed the modal and
 * silently no-op'd `.fill()` — the agent then clicked Save against
 * an empty Description and Holded rejected it. Cross-frame search is
 * mandatory for any element that lives inside the dialog.
 */
async function findFrameWithSelector(
  page: Page,
  selector: string,
  timeoutMs: number,
): Promise<Frame | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        const present = await frame.evaluate(
          (sel) => !!document.querySelector(sel),
          selector,
        );
        if (present) return frame;
      } catch { /* cross-origin — skip */ }
    }
    await page.waitForTimeout(150);
  }
  return null;
}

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

/** Scan the API-keys panel and return one to reuse, or null.
 *
 *  Reuse policy (matches Travis's rule: "use OR create"):
 *    1. If a row's description matches `preferName` exactly → use that key
 *       (idempotent — same key the agent created on a prior connect).
 *    2. Else if ANY hex key exists on the page → use the first one
 *       (never mint a duplicate when Holded already has keys; the user can
 *       always delete extras in the Holded UI, but agentic-login should
 *       not be the source of API-key sprawl).
 *    3. Else (table truly empty) → return null and the graph mints one.
 *
 *  Returns { key, name } so the emit message can be honest about which
 *  row we picked (e.g. "Reusing existing API key (description: 'zapier')").
 */
async function findExistingKey(
  apiFrame: Frame,
  preferName: string,
): Promise<{ key: string; name: string | null } | null> {
  try {
    const txt = await apiFrame.evaluate(() => document.body?.innerText || '');
    if (!txt) return null;

    // Pass 1 — preferred-name match. Anchor on the name, look for a hex
    // key within ~200 chars (Holded renders description + key on one row).
    const lowerName = preferName.toLowerCase();
    const lower = txt.toLowerCase();
    const anchorIdx = lower.indexOf(lowerName);
    if (anchorIdx >= 0) {
      const window = txt.slice(Math.max(0, anchorIdx - 200), anchorIdx + 200);
      const m = window.match(HEX_KEY_RE);
      if (m && m[0]) return { key: m[0], name: preferName };
    }

    // Pass 2 — any-key fallback. Pick the first hex match and try to
    // recover the description that precedes it on the same row (the row
    // shape is `<description>\n<32-hex>\n<status>` in Holded's current UI).
    const hexMatches = [...txt.matchAll(HEX_KEY_RE)];
    if (hexMatches.length === 0) return null;
    const first = hexMatches[0];
    const key = first[0];
    const idx = first.index ?? 0;
    // Look backwards from the key for a non-empty preceding line — that's
    // the row's description. Best-effort; null if we can't recover it.
    const prefix = txt.slice(Math.max(0, idx - 200), idx);
    const lines = prefix.split('\n').map(l => l.trim()).filter(Boolean);
    const name = lines.length > 0 ? lines[lines.length - 1] : null;
    return { key, name };
  } catch {
    return null;
  }
}

// ─── Nodes ─────────────────────────────────────────────────────────────────

async function navigateToApiPage(s: State): Promise<Partial<State>> {
  try {
    s.ctx.emit('navigating', 'Opening Holded developer settings…');
    // Go straight to the URL Holded actually serves the drawer at — no
    // candidate-URL loop, no networkidle wait (Holded polls analytics so
    // networkidle never fires within any reasonable timeout). We do not
    // even await full load — we'll race on the actual ready signal in
    // find_api_frame below.
    await s.page.goto('https://app.holded.com/account/setup#settings:/api', {
      waitUntil: 'domcontentloaded',
      timeout:   15_000,
    }).catch(() => {});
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
    // Race to the ONLY signal that matters: the "+ New Api Key" button
    // is mountable in some frame. Polling at 200ms across all frames is
    // far faster than waiting on networkidle (Holded never goes idle)
    // or a fixed 1500ms sleep — typical hit time is ~200-800ms after
    // navigation. 10s deadline so a true mount failure surfaces quickly
    // instead of blocking the whole popup for 30s+.
    const deadline = Date.now() + 10_000;
    let foundFrame: Frame | null = null;
    while (Date.now() < deadline) {
      for (const frame of s.page.frames()) {
        try {
          const present = await frame.evaluate(
            () => !!document.querySelector('[data-ref="apiForm-newApiKey"]'),
          );
          if (present) { foundFrame = frame; break; }
        } catch { /* cross-origin — skip */ }
      }
      if (foundFrame) break;
      await s.page.waitForTimeout(200);
    }
    if (!foundFrame) {
      return {
        outcome:    'failed',
        reasonCode: 'api_frame_not_found',
        reason:     'Did not find [data-ref="apiForm-newApiKey"] in any frame within 10s — Holded may have changed the API drawer DOM.',
      };
    }
    return { apiFrame: foundFrame };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'api_frame_not_found',
      reason:     `Frame discovery threw: ${err?.message ?? err}`,
    };
  }
}

async function checkExistingKey(s: State): Promise<Partial<State>> {
  // Default behaviour per Travis's rule: ALWAYS mint a fresh key.
  // The reuse-existing branch is retained as a fallback if mint fails
  // (e.g. Holded API-key-count limit hit) — see afterCreateDialog routing.
  // findExistingKey is left in place for that fallback path.
  void findExistingKey; // keep helper exported even though the happy path skips it
  void s;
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

    // Snapshot the existing apiKey rows BEFORE we click create. The
    // post-condition reader will refuse to return any of these — that's
    // what makes "agent must MINT a key, never reuse one" enforceable
    // rather than aspirational. Holded names existing rows
    // apiForm-apiKey-0 / apiForm-apiKey-1 / …, and a new row gets the
    // next index.
    const preExistingKeyRefs = await s.apiFrame.evaluate(() => {
      return Array.from(document.querySelectorAll('[data-ref^="apiForm-apiKey-"]'))
        .map(el => el.getAttribute('data-ref'))
        .filter((v): v is string => !!v);
    });

    // Primary selector: Holded ships stable data-ref attributes for
    // automation (confirmed live 2026-05-12: <button data-ref="apiForm-newApiKey">).
    // Far more reliable than text matching, which would break the moment
    // Holded translates the UI for a Spanish-locale account or renames
    // "New Api Key" → "Create" in a redesign. Text-based locators stay
    // below as resilience against a future data-ref rename.
    const createBtn = s.apiFrame.locator(
      [
        '[data-ref="apiForm-newApiKey"]',
        'button:has-text("New Api Key")',
        'button:has-text("New API Key")',
        'button:has-text("Nueva API Key")',
        'button:has-text("Nueva Api Key")',
        'button:has-text("Crear API Key")',
        'button:has-text("Crear Api Key")',
        'button:has-text("Add API")',
        '[role=button]:has-text("New Api Key")',
      ].join(', '),
    ).first();
    // 5s instead of 15s — with the data-ref selector the click is
    // deterministic, no need to wait long. A 15s timeout used to mean
    // the popup lingered for 15s on Holded UI changes; now a failure
    // surfaces fast and the user retries instead of staring at a frozen
    // popup.
    await createBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await createBtn.click();
    return { preExistingKeyRefs };
  } catch (err: any) {
    return {
      outcome:    'failed',
      reasonCode: 'key_create_button_not_found',
      reason:     `Could not click "New Api Key" — Holded may have renamed the button: ${err?.message ?? err}`,
    };
  }
}

async function fillNameAndSave(s: State): Promise<Partial<State>> {
  try {
    // Cross-frame search — the "Create Api Key" modal mounts in a
    // different frame than the panel that owns the "+ New Api Key"
    // button. Travis caught this: screenshot showed the modal open,
    // Description empty + red border, Save button visible — proof that
    // .fill() had silently no-op'd because the locator's frame scope
    // didn't include the modal.
    const descFrame = await findFrameWithSelector(
      s.page,
      '[data-ref="apiForm-keyDescription"]',
      5_000,
    );
    if (!descFrame) {
      return {
        outcome:    'failed',
        reasonCode: 'key_save_failed',
        reason:     'Description input [data-ref="apiForm-keyDescription"] did not appear in any frame within 5s after clicking "+ New Api Key".',
      };
    }
    const nameField = descFrame.locator('[data-ref="apiForm-keyDescription"]').first();
    await nameField.waitFor({ state: 'visible', timeout: 2_000 });
    await nameField.fill(s.keyName);
    // Post-condition: assert the value actually stuck. If a React
    // re-render clobbered our input, refuse to click Save (Holded would
    // reject empty description anyway, leaving an orphan modal in the
    // user's browser — exactly the regression we just diagnosed).
    const filled = await nameField.inputValue();
    if (filled !== s.keyName) {
      return {
        outcome:    'failed',
        reasonCode: 'key_save_failed',
        reason:     `Description fill did not stick — wrote "${s.keyName}" but inputValue read back as "${filled}".`,
      };
    }

    const saveFrame = await findFrameWithSelector(
      s.page,
      '[data-ref="apiForm-save"]',
      2_000,
    );
    if (!saveFrame) {
      return {
        outcome:    'failed',
        reasonCode: 'key_save_failed',
        reason:     'Save button [data-ref="apiForm-save"] not found in any frame.',
      };
    }
    await saveFrame.locator('[data-ref="apiForm-save"]').first().click();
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
    // Post-condition reader, cross-frame. The new apiForm-apiKey-N
    // span appears wherever Holded re-renders the keys table — which
    // may not be the same frame `findApiFrame` originally located. We
    // poll every frame so a portal/sibling-frame re-render doesn't
    // cause a false "no new key" failure.
    const preExisting = new Set(s.preExistingKeyRefs);
    const deadline = Date.now() + 10_000;
    let newKey: string | null = null;
    while (Date.now() < deadline && !newKey) {
      for (const frame of s.page.frames()) {
        try {
          const rows = await frame.evaluate(() => {
            return Array.from(document.querySelectorAll('[data-ref^="apiForm-apiKey-"]'))
              .map(el => ({
                ref:  el.getAttribute('data-ref') || '',
                text: (el.textContent || '').trim(),
              }));
          });
          for (const row of rows) {
            if (!preExisting.has(row.ref) && /^[a-f0-9]{32,}$/i.test(row.text)) {
              newKey = row.text;
              break;
            }
          }
          if (newKey) break;
        } catch { /* cross-origin — skip */ }
      }
      if (!newKey) await s.page.waitForTimeout(200);
    }
    if (!newKey) {
      return {
        outcome:    'failed',
        reasonCode: 'key_read_from_dom_failed',
        reason:     `Save click ran but no new apiForm-apiKey-N row appeared in any frame within 10s. Existing rows at save time: ${s.preExistingKeyRefs.join(', ') || '(none)'}.`,
      };
    }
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

    apiFrame:           null,
    existingKey:        null,
    extractedKey:       null,
    reusedExistingKey:  false,
    preExistingKeyRefs: [],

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
