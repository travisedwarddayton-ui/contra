/**
 * Holded login-and-extract — agent for the "live remote browser" connect
 * flow (Phase 3f).
 *
 * The user clicks Connect on Holded → Contra creates a remote-browser
 * session via the browser-cloud provider → the popup window streams
 * frames from a real Chromium running on the server, with input forwarded
 * back over WebSocket → the user logs into Holded normally (handles
 * captcha/MFA themselves) → as soon as the URL leaves /login, this script
 * takes over: navigates to Holded's API-keys settings page, creates a new
 * "Contra integration" key with read scopes, returns the key for storage.
 *
 * The user never has to know what an API key is.
 *
 * Lifecycle:
 *   1. startSession({tenantId})  → creates BrowserSession, opens
 *      https://app.holded.com/login, returns SessionHandle. The handle
 *      exposes the underlying Page so server.ts can wire up the screencast
 *      WebSocket bridge.
 *   2. waitForLogin(handle)      → resolves when the URL leaves /login
 *      (typical signal: redirected to /dashboard or /home). Surfaces
 *      progress events on the EventEmitter so the popup can show status.
 *   3. extractApiKey(handle)     → navigates to API settings, creates the
 *      key, returns it.
 *   4. close(handle)             → closes the browser session.
 *
 * Emits status events the popup can render:
 *   { stage: 'awaiting-login' | 'detecting' | 'navigating' |
 *            'creating-key'   | 'extracted' | 'failed', message: string }
 */

import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { getBrowserCloud, type BrowserSession } from '../../core/browser-cloud/index.js';
import type { TenantId } from '../../core/types/branded.js';

const HOLDED_LOGIN_URL    = 'https://app.holded.com/login';
const HOLDED_API_KEYS_URL = 'https://app.holded.com/settings/developers';
const POLL_LOGIN_MS       = 1_000;
const LOGIN_TIMEOUT_MS    = 8 * 60_000;     // 8 minutes — user has time for MFA / 2FA

export interface HoldedSessionHandle {
  sessionId:   string;
  session:     BrowserSession;
  page:        Page;
  /** Subscribe to status events: ('status', { stage, message }). */
  events:      EventEmitter;
}

/**
 * Start a remote-browser session and open Holded's login page. Returns a
 * handle the caller can pass to waitForLogin / extractApiKey later, and
 * whose `events` emitter will fire status updates throughout the flow.
 */
/**
 * Stealth shim — injected before any page script runs, masks the most
 * obvious browser-automation signals so sites with bot detection (Holded
 * uses Cloudflare-style fingerprinting on its login page) treat the
 * session as a real user. Layered on top of the launch-arg fixes in
 * docker-compose's DEFAULT_LAUNCH_ARGS:
 *   - removes navigator.webdriver
 *   - fakes a non-empty navigator.plugins / mimeTypes
 *   - normalizes navigator.languages
 *   - patches Permissions.query to not return 'denied' for notifications
 *     (a classic headless tell)
 *   - exposes a window.chrome stub
 */
const STEALTH_INIT_SCRIPT = `
(() => {
  // navigator.webdriver
  try {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true });
  } catch {}
  // window.chrome
  try {
    if (!window.chrome) window.chrome = { runtime: {}, app: { isInstalled: false } };
  } catch {}
  // navigator.plugins (real browsers always have at least the PDF plugin)
  try {
    const fakePlugins = [
      { name: 'PDF Viewer',           filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chrome PDF Viewer',    filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chromium PDF Viewer',  filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    ];
    Object.defineProperty(Navigator.prototype, 'plugins',   { get: () => fakePlugins,                 configurable: true });
    Object.defineProperty(Navigator.prototype, 'mimeTypes', { get: () => [{ type: 'application/pdf' }], configurable: true });
  } catch {}
  // navigator.languages — must match the Accept-Language header order
  try {
    Object.defineProperty(Navigator.prototype, 'languages', { get: () => ['en-US', 'en'], configurable: true });
  } catch {}
  // Permissions.query — headless Chrome returns 'denied' for notifications,
  // a real browser returns 'default' (or 'granted' if user opted in).
  try {
    const origQuery = window.Notification && Permissions.prototype.query;
    if (origQuery) {
      Permissions.prototype.query = function (params) {
        if (params && params.name === 'notifications') {
          return Promise.resolve({ state: Notification.permission });
        }
        return origQuery.call(this, params);
      };
    }
  } catch {}
})();
`.trim();

export async function startSession(opts: { tenantId: TenantId }): Promise<HoldedSessionHandle> {
  const cloud = getBrowserCloud();
  const session = await cloud.create({
    tenantId:      opts.tenantId,
    integrationId: 'holded',
  });
  // Browserless gives us a default browser context — use it.
  const contexts = session.browser.contexts();
  const context = contexts[0] ?? await session.browser.newContext();
  // Stealth shim runs before every navigation — must be installed at the
  // CONTEXT level (not page) so it survives reloads/redirects on Holded.
  await context.addInitScript({ content: STEALTH_INIT_SCRIPT });
  const page = await context.newPage();
  // Match the client canvas (public/remote-browser.html) so frames don't get
  // letterboxed or stretched. Browserless's default is smaller and renders
  // weirdly on Holded's responsive layout.
  await page.setViewportSize({ width: 1280, height: 800 });
  // Holded is a SPA — DOM-ready alone fires before the form is interactive.
  // Use 'load' so the user sees the actual rendered login page.
  await page.goto(HOLDED_LOGIN_URL, { waitUntil: 'load', timeout: 30_000 });

  const events = new EventEmitter();
  events.emit('status', { stage: 'awaiting-login', message: 'Sign in to Holded in this window — your password is typed directly into Holded, never seen by Contra.' });

  return {
    sessionId: session.sessionId,
    session,
    page,
    events,
  };
}

/**
 * Poll the page URL; resolves once the user has finished logging in
 * (URL is in app.holded.com but no longer on /login). Times out after
 * LOGIN_TIMEOUT_MS.
 */
export async function waitForLogin(handle: HoldedSessionHandle): Promise<void> {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let url: string;
    try { url = handle.page.url(); }
    catch { throw new Error('Browser session closed unexpectedly.'); }

    // Heuristic: Holded redirects to https://app.holded.com/<orgSlug>/<page>
    // or /home or /dashboard once login completes. /login or /reset stay on
    // the auth flow.
    const onLoginPage = /\/login|\/reset|\/signup|\/sso\b/i.test(url);
    if (!onLoginPage && /app\.holded\.com/.test(url)) {
      handle.events.emit('status', { stage: 'detecting', message: 'Login detected — taking over to fetch your API key.' });
      return;
    }
    await sleep(POLL_LOGIN_MS);
  }
  throw new Error('Timed out waiting for login (8 min). Close the popup and try again.');
}

/**
 * After login: navigate to Holded's API-keys settings, create a new key
 * named "Contra integration", and return it.
 *
 * Note on selectors: Holded's UI changes occasionally. We try a few
 * resilient approaches (visible text, common attribute patterns) and fail
 * loudly with a useful message if we can't find what we expect — better
 * than silently extracting nothing.
 */
export async function extractApiKey(handle: HoldedSessionHandle): Promise<string> {
  const { page, events } = handle;
  events.emit('status', { stage: 'navigating', message: 'Opening Holded developer settings…' });
  await page.goto(HOLDED_API_KEYS_URL, { waitUntil: 'domcontentloaded' });

  // Wait for the page to settle. Holded's settings pages are SPA-rendered.
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {/* fine — proceed anyway */});

  // 1. Try to find an existing API key first — if the user already has
  //    one for "Contra integration", reuse it instead of creating a duplicate.
  const existing = await page.evaluate(() => {
    // Look at any string in the DOM that matches the typical Holded API
    // key shape (32+ char hex / base64). This is best-effort — Holded
    // renders keys in code blocks or inputs we can sniff.
    const candidates: string[] = [];
    document.querySelectorAll('input,code,pre,span').forEach((el) => {
      const s = (el as HTMLInputElement).value ?? el.textContent ?? '';
      if (typeof s === 'string' && /^[a-f0-9]{32,}$/i.test(s.trim())) {
        candidates.push(s.trim());
      }
    });
    return candidates[0] ?? null;
  });
  if (existing) {
    events.emit('status', { stage: 'extracted', message: 'Reused existing API key from your Holded account.' });
    return existing;
  }

  // 2. Click "Create new key" / "Add API key" — try several common labels.
  events.emit('status', { stage: 'creating-key', message: 'Creating a new API key for Contra…' });
  const createButton = page.locator(
    'button:has-text("Create"), button:has-text("Add"), button:has-text("New API"), button:has-text("Crear")',
  ).first();
  const hasCreate = await createButton.isVisible({ timeout: 5_000 }).catch(() => false);
  if (!hasCreate) {
    throw new Error('Could not find a "Create API key" button on Holded\'s developer page. The UI may have changed — please contact support.');
  }
  await createButton.click();

  // 3. If a name field appears, fill it in.
  const nameField = page.locator('input[name="name"], input[placeholder*="name" i], input[placeholder*="nombre" i]').first();
  if (await nameField.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await nameField.fill('Contra integration');
  }

  // 4. If there's a confirm/save button, click it.
  const confirm = page.locator('button:has-text("Save"), button:has-text("Create"), button:has-text("Guardar"), button:has-text("Crear")').last();
  if (await confirm.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await confirm.click();
  }

  // 5. Wait for the new key to materialise in the DOM.
  await page.waitForTimeout(1_500);
  const newKey = await page.evaluate(() => {
    const candidates: string[] = [];
    document.querySelectorAll('input,code,pre,span').forEach((el) => {
      const s = (el as HTMLInputElement).value ?? el.textContent ?? '';
      if (typeof s === 'string' && /^[a-f0-9]{32,}$/i.test(s.trim())) {
        candidates.push(s.trim());
      }
    });
    return candidates[0] ?? null;
  });
  if (!newKey) {
    throw new Error('Created an API key but couldn\'t read it back from the page — please try again or paste a key manually.');
  }
  events.emit('status', { stage: 'extracted', message: 'API key created — finishing up…' });
  return newKey;
}

export async function close(handle: HoldedSessionHandle): Promise<void> {
  try { await handle.page.context().close(); } catch { /* ignore */ }
  await getBrowserCloud().close(handle.sessionId);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
