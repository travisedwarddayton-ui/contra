/**
 * Holded agentic-login extractor.
 *
 * User flow:
 *   1. Click Connect on Holded in the wizard
 *   2. Popup opens with https://app.holded.com/login streamed from Browserless
 *   3. User signs in normally — handles captcha / 2FA themselves
 *   4. Once URL leaves /login, this extractor takes over:
 *      - Navigate to https://app.holded.com/settings/developers
 *      - Look for an existing API key first (avoid creating duplicates)
 *      - If none, click "Create" / "Add API key", optionally name it
 *        "Contra integration", click Save, read the key from the DOM
 *   5. register() persists the key, registers mcp-holded with mcporter,
 *      schedules the refresh job, marks connected.
 *
 * Selectors are best-effort: tries multiple common labels (English/Spanish)
 * and falls back to a hex-shape regex over inputs/code/spans. Holded's UI
 * changes occasionally; if extraction fails we surface a clean error so
 * the user knows what to expect.
 */

import type { Page, Frame } from 'playwright-core';
import type { AgenticLoginExtractor, ExtractorContext } from './types.js';
import { saveCredentials } from '../integration-credentials.js';
import { connectIntegration } from '../../integrations/registry.js';
import { enqueueJob, scheduleRecurring, QUEUE_REFRESH } from '../queue/index.js';
import { registerTenantWorkers } from '../agents/workers.js';
import * as holdedAgent from '../../agents/holded/graph.js';

const HOLDED_LOGIN_URL = 'https://app.holded.com/login';
/**
 * Holded's API-key management page. Confirmed 2026-05 from
 * help.holded.com/en/articles/6896051 — they moved it from
 * /settings/developers to /api. Kept old paths as fallbacks so a future
 * Holded re-org doesn't immediately break the agentic-login flow.
 */
const HOLDED_API_KEY_CANDIDATE_URLS = [
  'https://app.holded.com/api',
  'https://app.holded.com/settings/developers/api-keys',
  'https://app.holded.com/settings/developers',
  'https://app.holded.com/control-panel/developers',
];

/**
 * Stealth shim — masks the most obvious browser-automation signals so
 * Holded's bot-detection treats the session as a real user. Layered on
 * top of the launch flags configured on the Browserless container
 * (DEFAULT_LAUNCH_ARGS in docker-compose.yml).
 */
const STEALTH_INIT_SCRIPT = `
(() => {
  try { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true }); } catch {}
  try { if (!window.chrome) window.chrome = { runtime: {}, app: { isInstalled: false } }; } catch {}
  try {
    const fakePlugins = [
      { name: 'PDF Viewer',           filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chrome PDF Viewer',    filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chromium PDF Viewer',  filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    ];
    Object.defineProperty(Navigator.prototype, 'plugins',   { get: () => fakePlugins,                 configurable: true });
    Object.defineProperty(Navigator.prototype, 'mimeTypes', { get: () => [{ type: 'application/pdf' }], configurable: true });
  } catch {}
  try { Object.defineProperty(Navigator.prototype, 'languages', { get: () => ['en-US', 'en'], configurable: true }); } catch {}
  try {
    const origQuery = window.Notification && Permissions.prototype.query;
    if (origQuery) {
      Permissions.prototype.query = function (params) {
        if (params && params.name === 'notifications') return Promise.resolve({ state: Notification.permission });
        return origQuery.call(this, params);
      };
    }
  } catch {}
})();
`.trim();

export const holdedExtractor: AgenticLoginExtractor = {
  id:         'holded',
  name:       'Holded',
  loginUrl:   HOLDED_LOGIN_URL,
  contextInit: STEALTH_INIT_SCRIPT,

  async isLoggedIn(page) {
    // Step 1 — domain check. Off-domain (Google OAuth redirect, Holded
    // marketing site, etc.) is never logged-in.
    const url = page.url();
    if (!/app\.holded\.com/.test(url)) return false;

    // Step 2 — URL deny-list. Covers every auth-flow path I could
    // enumerate from Holded across EN + ES + their post-2024 redesign.
    // Crucially includes verify/2fa/mfa/code/challenge — the MFA bug
    // came from /login alone being too narrow. Also denies /sso/*
    // and /auth/* prefix paths, which Holded uses for OAuth bridges.
    const AUTH_PATHS = /\/(login|signup|register|reset(-password)?|forgot|sso|auth|verify|verification|2fa|mfa|otp|code|challenge|two-factor|confirm)(\/|$|\?)/i;
    if (AUTH_PATHS.test(url)) return false;

    // Step 3 — DOM probe. Even if the URL slipped past the deny-list
    // (Holded adds a new MFA path, redesigns auth flow, …), a visible
    // password/OTP/code input means we're still authenticating. This is
    // the safety net: catches any auth URL pattern we didn't think to
    // enumerate above.
    const authInput = page.locator(
      [
        'input[type=password]:visible',
        'input[name=otp]:visible',
        'input[name=code]:visible',
        'input[name=verificationCode]:visible',
        'input[autocomplete=one-time-code]:visible',
        'input[inputmode=numeric][maxlength="6"]:visible',
        'input[placeholder*="code" i]:visible',
        'input[placeholder*="código" i]:visible',
      ].join(', '),
    ).first();
    const stillAuthing = await authInput.isVisible({ timeout: 500 }).catch(() => false);
    if (stillAuthing) return false;

    return true;
  },

  async extract(page: Page, ctx: ExtractorContext): Promise<Record<string, string>> {
    ctx.emit('navigating', 'Opening Holded developer settings…');
    await navigateToApiKeysPage(page, ctx);
    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    // Holded mounts the developer panel lazily — give it a beat.
    await page.waitForTimeout(1_500);

    // Holded sometimes hosts the panel in an iframe (the /account/setup
    // modal), sometimes in the main frame. findApiFrame picks whichever
    // one has the API content; falls back to the main frame.
    const apiFrame = await findApiFrame(page);

    // Click "+ New Api Key". Selectors must mention "API" / "Key" —
    // no plain "Create"/"Crear" matchers (those previously matched
    // "Create company" buttons elsewhere on the Holded UI). If none of
    // these match, locator.click() will throw with a clean error;
    // we never click ambiguously.
    ctx.emit('creating-key', 'Creating a new "Contra" API key…');
    const createBtn = apiFrame.locator(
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

    // Fill the description in whatever dialog Holded opens.
    const dialog = apiFrame.locator('[role=dialog], .modal, .dialog').first();
    await dialog.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
    const nameField = dialog.locator(
      'input[name="name"], input[name="description"], input[placeholder*="name" i], input[placeholder*="nombre" i], input[placeholder*="description" i], input[placeholder*="descripción" i]',
    ).first();
    if (await nameField.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await nameField.fill('Contra');
    }

    // Save — scoped to the dialog so we can't match a page-level
    // "Save" button on a different Holded flow.
    const confirm = dialog.locator(
      'button:has-text("Save"), button:has-text("Guardar"), button[type=submit]',
    ).last();
    await confirm.waitFor({ state: 'visible', timeout: 3_000 });
    await confirm.click();

    // After Save, Holded either:
    //   (a) shows a one-time "copy this now" modal with the new key, or
    //   (b) closes the dialog and adds a new row to the keys table.
    // Poll every frame for a fresh hex key, preferring one that appears
    // near the "Contra" description we just typed. Up to 10s lets the
    // confirmation modal mount or the table refresh.
    const newKey = await waitForNewKey(page, ctx, 10_000);
    ctx.emit('extracted', 'API key created — wiring up Contra…');
    return { apiKey: newKey };
  },

  async register(creds, ctx) {
    if (!creds.apiKey) throw new Error('Holded extractor returned no apiKey');
    await saveCredentials(ctx.tenantId, 'holded', { apiKey: creds.apiKey });
    const result = await holdedAgent.invokeConnect(ctx.tenantId, creds.apiKey);
    if (result.status !== 'connected') {
      throw new Error(`Holded refused the extracted key: ${result.message ?? 'unknown error'}`);
    }
    registerTenantWorkers(ctx.tenantId);
    await scheduleRecurring(
      ctx.tenantId,
      QUEUE_REFRESH,
      { tenantId: ctx.tenantId, agentId: holdedAgent.HOLDED_AGENT_ID, workflow: 'refresh', integrationId: 'holded' },
      { every: 15 * 60 * 1000 },
      `tenant:${ctx.tenantId}:holded:refresh`,
    );
    await enqueueJob(ctx.tenantId, QUEUE_REFRESH, {
      tenantId: ctx.tenantId, agentId: holdedAgent.HOLDED_AGENT_ID, workflow: 'refresh', integrationId: 'holded',
    });
    await connectIntegration(ctx.tenantId, 'holded', {});
  },
};

/**
 * Navigate to Holded's API-keys page robustly. Holded has restructured
 * their settings hierarchy more than once; rather than hardcode one path
 * we try a list of known/likely candidates, falling back to a DOM walk
 * over the settings sidebar. Throws only if every strategy 404s.
 */
async function navigateToApiKeysPage(page: Page, ctx: ExtractorContext): Promise<void> {
  for (const url of HOLDED_API_KEY_CANDIDATE_URLS) {
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    if (!(await is404(page))) return;
  }

  // DOM-walk fallback: open Holded root, look for an "API" or "Developer"
  // link in whatever the current settings UI is, click it. Covers the
  // case where Holded changes the URL again — as long as the link text
  // stays human-readable in EN or ES we'll find it.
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
    'Could not find Holded\'s API keys page. Holded may have moved it again — visit Settings → API in Holded directly and report the new URL.',
  );
}

/**
 * Detect Holded's "Página no encontrada / Page not found" 404 by both URL
 * heuristics and visible body text. Holded renders a soft 404 (HTTP 200
 * but a 404 page in the body), so we need DOM detection.
 */
async function is404(page: Page): Promise<boolean> {
  try {
    const txt = await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '');
    if (/404\b|Página no encontrada|Page not found/i.test(txt)) return true;
  } catch { /* ignore */ }
  return false;
}

/**
 * Poll every frame for a freshly-created API key after Save. Holded's
 * UX is one of:
 *   (a) a one-time "copy this now" modal showing the new key as text
 *   (b) the dialog closes and a new row appears in the keys table
 * We don't know which version we'll see, so we scan every frame's
 * innerText for hex strings. If "Contra" appears anywhere, we prefer
 * a hex match positioned near it; otherwise we take the most recent
 * hex match (last in DOM order, which on a table is the new row).
 */
async function waitForNewKey(page: Page, _ctx: ExtractorContext, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        const txt = await frame.evaluate(() => document.body?.innerText || '');
        if (!txt) continue;
        const hexes = [...txt.matchAll(/\b[a-f0-9]{32,}\b/gi)].map(m => ({ key: m[0], idx: m.index ?? 0 }));
        if (hexes.length === 0) continue;
        const contraIdx = txt.toLowerCase().indexOf('contra');
        if (contraIdx >= 0) {
          const after = hexes.find(h => h.idx > contraIdx);
          if (after) return after.key;
        }
        // No "Contra" anchor found — take the last hex in DOM order
        // (newly-created table rows are appended).
        return hexes[hexes.length - 1].key;
      } catch { /* cross-origin frame — skip */ }
    }
    await page.waitForTimeout(500);
  }
  const frameUrls = page.frames().map(f => f.url()).filter(u => u && u !== 'about:blank');
  throw new Error(
    `Saved the new API key but couldn't read it back within ${timeoutMs / 1000}s. ` +
    `Current URL: ${page.url()}. Frame URLs: ${frameUrls.join(', ') || '(none)'}. ` +
    `Open Holded → Settings → Developers → API to see what state it's in.`,
  );
}

/**
 * Find the frame that hosts Holded's API-keys panel. Holded embeds the
 * developer-settings UI inside an iframe (the `/account/setup` modal),
 * so the top page's body has none of the API content. We walk every
 * frame in the page and pick the first one whose body mentions any of
 * the API-section markers in EN or ES. Falls back to the main frame
 * (which means future Holded restructures that drop the iframe still
 * work without code changes).
 */
async function findApiFrame(page: Page): Promise<Frame> {
  const markerRe = /APIKEY|API key|Nueva API|API documentation|Documentación|Desarrolladores/i;
  for (const frame of page.frames()) {
    try {
      const has = await frame.evaluate(
        (re) => new RegExp(re, 'i').test(document.body?.innerText || ''),
        markerRe.source,
      );
      if (has) return frame;
    } catch { /* cross-origin frames throw — skip */ }
  }
  return page.mainFrame();
}

