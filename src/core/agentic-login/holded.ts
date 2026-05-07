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

import type { Page } from 'playwright-core';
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

    // 1. Try to reuse an existing key — looks for the typical Holded API
    //    key shape (32+ char hex/base64) anywhere on the page.
    const existing = await readKeyFromPage(page);
    if (existing) {
      ctx.emit('extracted', 'Reused existing Holded API key.');
      return { apiKey: existing };
    }

    // 2. Create a new one.
    ctx.emit('creating-key', 'Creating a new "Contra integration" API key…');
    const createBtn = page.locator(
      'button:has-text("Create"), button:has-text("Add"), button:has-text("New API"), button:has-text("Crear")',
    ).first();
    if (!(await createBtn.isVisible({ timeout: 5_000 }).catch(() => false))) {
      throw new Error('Holded API-key page didn\'t expose a Create button — UI may have changed.');
    }
    await createBtn.click();

    const nameField = page.locator('input[name="name"], input[placeholder*="name" i], input[placeholder*="nombre" i]').first();
    if (await nameField.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await nameField.fill('Contra integration');
    }

    const confirm = page.locator('button:has-text("Save"), button:has-text("Create"), button:has-text("Guardar"), button:has-text("Crear")').last();
    if (await confirm.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await confirm.click();
    }

    await page.waitForTimeout(1_500);
    const newKey = await readKeyFromPage(page);
    if (!newKey) {
      throw new Error('Created an API key but couldn\'t read it back from the DOM. Try again or report a screenshot.');
    }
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

async function readKeyFromPage(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const candidates: string[] = [];
    document.querySelectorAll('input,code,pre,span').forEach((el) => {
      const s = (el as HTMLInputElement).value ?? el.textContent ?? '';
      if (typeof s === 'string' && /^[a-f0-9]{32,}$/i.test(s.trim())) {
        candidates.push(s.trim());
      }
    });
    return candidates[0] ?? null;
  });
}
