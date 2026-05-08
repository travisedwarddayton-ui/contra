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

  isLoggedIn(url) {
    // Holded redirects to /<orgSlug> or /home / /dashboard after login.
    // /login, /reset, /signup, /sso/* are auth flows we wait through.
    return /app\.holded\.com/.test(url) && !/\/login|\/reset|\/signup|\/sso\b/i.test(url);
  },

  async extract(page: Page, ctx: ExtractorContext): Promise<Record<string, string>> {
    ctx.emit('navigating', 'Opening Holded developer settings…');
    await navigateToApiKeysPage(page, ctx);
    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    // Holded sometimes lazily mounts the API panel after networkidle —
    // give the iframe a beat to render its table before we scan.
    await page.waitForTimeout(800);

    // Holded's "Settings → Developers" panel is rendered inside an
    // iframe (the account-setup modal embeds it). page.locator and
    // page.evaluate only see the top frame, so we have to find the frame
    // that actually contains the API content and scope every read/click
    // to it. Without this, the previous version saw an empty page and
    // fell through to the (also iframe-blocked) create button — both
    // operations failed silently.
    const apiFrame = await findApiFrame(page);
    ctx.emit('navigating', `Located API panel${apiFrame === page.mainFrame() ? '' : ' (in iframe)'}.`);

    // 1. Try to reuse an existing key. We prefer one we created
    //    ourselves (description matches /contra/i) so repeat connects
    //    don't pile up duplicate keys; otherwise reuse the first key.
    //    Per Holded's docs only the FIRST key created on the account has
    //    read+write, all later keys are read-only — so creating a new
    //    key on accounts that already have one would actively be worse
    //    than reuse.
    const existing = await readKeyFromFrame(apiFrame);
    if (existing) {
      const label = existing.description ? ` ("${existing.description}")` : '';
      ctx.emit('extracted', `Reusing existing Holded API key${label} — no new key created.`);
      return { apiKey: existing.key };
    }

    // 2. No keys exist yet — create one named "Contra".
    //
    // Defensive after a 2026-05-08 incident where loose selectors
    // (matching plain "Create" / "Crear") clicked random Holded
    // onboarding buttons instead of "+ New Api Key", spawning unwanted
    // Holded entities. New rules:
    //   - selectors must mention "API" or "Key" — never plain "Create"
    //   - we ASSERT the API table is present (header text "APIKEY")
    //     before any click, so a navigation that lands on the wrong
    //     page surfaces a clear error instead of trashing the account
    //   - confirm-button selectors are scoped inside a dialog/modal,
    //     not the whole frame, so they can't match the page-level
    //     "Create company" buttons
    if (!(await apiFrame.locator('text=/APIKEY|API\\s*Key/i').first().isVisible({ timeout: 3_000 }).catch(() => false))) {
      throw new Error(
        'Could not confirm we\'re on the Holded API-keys panel — refusing to click anything to avoid creating unrelated entities. Please open Holded → Settings → Developers → API directly and click "+ New Api Key" yourself; we\'ll pick it up on next reconnect.',
      );
    }

    ctx.emit('creating-key', 'Creating a new "Contra" API key…');
    const createBtn = apiFrame.locator(
      [
        // Must mention API or Key. No plain "Create"/"Crear" — too broad.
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
    if (!(await createBtn.isVisible({ timeout: 5_000 }).catch(() => false))) {
      throw new Error(
        'Holded\'s "+ New Api Key" button isn\'t where we expected. Open Holded → Settings → Developers → API and click it manually; we\'ll re-detect on next connect.',
      );
    }
    await createBtn.click();

    // Wait for the create-key dialog to open before filling — without
    // this we can race the dialog mount.
    const dialog = apiFrame.locator('[role=dialog], .modal, .dialog').first();
    await dialog.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});

    const nameField = dialog.locator(
      'input[name="name"], input[name="description"], input[placeholder*="name" i], input[placeholder*="nombre" i], input[placeholder*="description" i], input[placeholder*="descripción" i]',
    ).first();
    if (await nameField.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await nameField.fill('Contra');
    }

    // Confirm button — scoped to the dialog so it can't accidentally
    // match a page-level "Create" button. The dialog's own primary
    // action is what we want.
    const confirm = dialog.locator(
      'button:has-text("Save"), button:has-text("Guardar"), button[type=submit]',
    ).last();
    if (await confirm.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await confirm.click();
    }

    await page.waitForTimeout(1_500);
    const newKey = await readKeyFromFrame(apiFrame);
    if (!newKey) {
      throw new Error(
        'Clicked Create but couldn\'t read the new key back. The dialog may have stayed open or Holded showed a confirmation step we don\'t recognise. Open Holded → Settings → Developers → API to see what state it\'s in.',
      );
    }
    ctx.emit('extracted', 'API key created — wiring up Contra…');
    return { apiKey: newKey.key };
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

/**
 * Scrape the API-keys panel for an existing key. Returns the key + its
 * description (the row's first column) if found. Scoped to the supplied
 * frame so it works whether Holded renders the panel in the main page
 * or an iframe.
 *
 * Selection priority:
 *   1. Any row whose description matches /contra/i — i.e. a key we
 *      created on a previous run.
 *   2. The first key on the page — Holded only grants read+write on the
 *      first key created, so reusing whatever's there is correct
 *      behaviour.
 */
async function readKeyFromFrame(
  frame: Frame,
): Promise<{ key: string; description: string | null } | null> {
  return frame.evaluate(() => {
    const txt = document.body?.innerText || '';
    if (!txt) return null;
    const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
    const isHeader = (s: string) =>
      /^(Description|APIKEY|Status|API|Descripción|Estado)$/i.test(s);
    const hexLine = /^[a-f0-9]{32,}$/i;

    let firstAny: { key: string; description: string | null } | null = null;
    let contraNamed: { key: string; description: string | null } | null = null;

    // For each hex line, the description is the closest non-header,
    // non-hex line above it (Holded's table renders cells vertically in
    // innerText: description on one line, key on the next).
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const inline = ln.match(/\b[a-f0-9]{32,}\b/i);
      if (!inline) continue;
      const key = inline[0];

      let description: string | null = null;
      for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
        const cand = lines[j];
        if (hexLine.test(cand)) continue;
        if (isHeader(cand)) continue;
        // Status column on Holded is just "1" or "0" — skip those too
        if (/^\d+$/.test(cand)) continue;
        description = cand;
        break;
      }

      const entry = { key, description };
      if (description && /contra/i.test(description) && !contraNamed) {
        contraNamed = entry;
      }
      if (!firstAny) firstAny = entry;
    }
    return contraNamed ?? firstAny;
  });
}
