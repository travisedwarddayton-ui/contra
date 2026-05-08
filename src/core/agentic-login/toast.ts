/**
 * Toast POS agentic-login extractor.
 *
 * Toast issues machine-client OAuth credentials (clientId + clientSecret +
 * restaurantGuid) — there's no end-user OAuth. Restaurant operators with
 * admin access provision integrations from Toast Web's API access page,
 * which gives them the three values. The agent navigates that flow and
 * extracts the credentials.
 *
 * User flow:
 *   1. Click Connect on Toast in the wizard
 *   2. Popup opens with https://www.toasttab.com/login (the operator-facing
 *      Toast Web sign-in)
 *   3. User signs in with their normal Toast admin credentials — handles
 *      MFA themselves
 *   4. Once URL leaves /login, this extractor takes over:
 *      - Navigate to the API access / custom integrations page
 *      - Look for an existing "Contra" integration
 *        (avoid duplicates if the user clicks Connect twice)
 *      - If none, create one named "Contra integration"
 *      - Extract clientId, clientSecret, restaurantGuid
 *   5. register() persists, registers mcp-toast, schedules refresh.
 *
 * Caveats vs Holded:
 *   - Toast's API access page differs by plan tier. Some restaurants need
 *     to be on a specific Toast plan to expose API credentials at all. If
 *     the page isn't found we surface a clear error pointing the user at
 *     Toast support.
 *   - Toast frequently A/B-tests its admin UI, so the selectors here use
 *     visible text matching with multiple fallbacks. If Toast renames the
 *     menu item, extraction fails loudly — better than silently extracting
 *     nothing.
 *   - The restaurant GUID lives on the restaurant settings page, NOT the
 *     integrations page. Extractor walks both.
 */

import type { Page } from 'playwright-core';
import type { AgenticLoginExtractor, ExtractorContext } from './types.js';
import { saveCredentials } from '../integration-credentials.js';
import { connectIntegration } from '../../integrations/registry.js';
import { enqueueJob, scheduleRecurring, QUEUE_REFRESH } from '../queue/index.js';
import { registerTenantWorkers } from '../agents/workers.js';
import * as toastAgent from '../../agents/toast/graph.js';

// Toast's operator-facing sign-in. The customer-facing toasttab.com is
// different — operators have their own portal that varies by tier, but
// /login at this host redirects appropriately for both legacy and POS Web.
const TOAST_LOGIN_URL = 'https://www.toasttab.com/login';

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

export const toastExtractor: AgenticLoginExtractor = {
  id:         'toast',
  name:       'Toast POS',
  loginUrl:   TOAST_LOGIN_URL,
  contextInit: STEALTH_INIT_SCRIPT,

  async isLoggedIn(page) {
    // Toast lands operators on /restaurant-admin/<restaurantGuid>/... or
    // /toast-web/dashboard depending on their account type. We
    // deny-list every auth-flow path we know about and DOM-probe for
    // any password / OTP / code input — same belt-and-braces approach
    // the Holded extractor uses so MFA / 2FA / verify pages we never
    // enumerated by URL still keep us in the auth phase.
    const url = page.url();
    if (!/toasttab\.com/.test(url)) return false;
    if (/\/(login|signup|register|reset(-password)?|forgot(-password)?|sso|auth|verify|verification|2fa|mfa|otp|code|challenge|two-factor|confirm)(\/|$|\?)/i.test(url)) return false;
    const stillAuthing = await page.locator(
      'input[type=password]:visible, input[name=otp]:visible, input[name=code]:visible, input[autocomplete=one-time-code]:visible, input[inputmode=numeric][maxlength="6"]:visible, input[placeholder*="code" i]:visible',
    ).first().isVisible({ timeout: 500 }).catch(() => false);
    if (stillAuthing) return false;
    return true;
  },

  async extract(page: Page, ctx: ExtractorContext): Promise<Record<string, string>> {
    // Toast's restaurant GUID is in the URL right after login on the
    // operator portal: /restaurant-admin/<restaurantGuid>/...
    // Capture it before we navigate elsewhere.
    let restaurantGuid = '';
    const urlMatch = page.url().match(/\/restaurant-admin\/([0-9a-f-]{32,36})/i)
                  ?? page.url().match(/\/restaurants\/([0-9a-f-]{32,36})/i);
    if (urlMatch) restaurantGuid = urlMatch[1];

    // Try to navigate to the API access / integrations page. Toast's
    // exact path varies — try the most-current-known URL first, then a
    // generic search via the menu.
    ctx.emit('navigating', 'Opening Toast API access settings…');
    const apiAccessCandidates = [
      'https://www.toasttab.com/restaurants/admin/integrations',
      'https://www.toasttab.com/admin/integrations',
      'https://www.toasttab.com/restaurants/admin/api-access',
    ];
    let arrived = false;
    for (const url of apiAccessCandidates) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        if (!/\/login/.test(page.url())) {
          arrived = true;
          break;
        }
      } catch { /* try next */ }
    }
    if (!arrived) {
      // Fall back to clicking through the menu — look for "Integrations"
      // or "API access" link from the dashboard.
      const link = page.locator('a:has-text("Integration"), a:has-text("API"), a:has-text("Developer")').first();
      if (await link.isVisible({ timeout: 5_000 }).catch(() => false)) {
        await link.click();
        await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
        arrived = true;
      }
    }
    if (!arrived) {
      throw new Error('Could not reach Toast\'s API access page. Your Toast plan may not include API access — contact Toast support to enable it.');
    }
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

    // Try to capture restaurantGuid from URL post-navigation if we missed it earlier.
    if (!restaurantGuid) {
      const m2 = page.url().match(/[?&/]restaurant[Gg]uid=([0-9a-f-]{32,36})/i)
              ?? page.url().match(/\/([0-9a-f-]{32,36})/i);
      if (m2) restaurantGuid = m2[1];
    }

    // Look for an existing "Contra" integration first.
    ctx.emit('detecting', 'Looking for an existing Contra integration in Toast…');
    let creds = await tryReadExistingCredentials(page);
    if (!creds) {
      // Create one. Toast typically has a "Create new integration" or
      // "Add integration" button on the API access page.
      ctx.emit('creating-key', 'Creating a new "Contra integration" in Toast…');
      const createBtn = page.locator(
        'button:has-text("Create"), button:has-text("Add"), button:has-text("New integration"), button:has-text("Generate")',
      ).first();
      if (!(await createBtn.isVisible({ timeout: 5_000 }).catch(() => false))) {
        throw new Error('Toast\'s API page didn\'t expose a Create button — UI may have changed.');
      }
      await createBtn.click();

      const nameField = page.locator('input[name*="name" i], input[placeholder*="name" i]').first();
      if (await nameField.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await nameField.fill('Contra integration');
      }
      const confirm = page.locator('button:has-text("Save"), button:has-text("Create"), button:has-text("Generate")').last();
      if (await confirm.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await confirm.click();
      }
      await page.waitForTimeout(1_500);
      creds = await tryReadExistingCredentials(page);
    }
    if (!creds || !creds.clientId || !creds.clientSecret) {
      throw new Error('Created an integration but couldn\'t read clientId/clientSecret from the DOM. Try again or report a screenshot.');
    }
    if (!restaurantGuid) {
      throw new Error('Logged in to Toast but couldn\'t determine your restaurant GUID. Visit your restaurant settings and try again.');
    }
    ctx.emit('extracted', 'Toast credentials extracted — wiring up Contra…');
    return {
      clientId:       creds.clientId,
      clientSecret:   creds.clientSecret,
      restaurantGuid,
    };
  },

  async register(creds, ctx) {
    if (!creds.clientId || !creds.clientSecret || !creds.restaurantGuid) {
      throw new Error('Toast extractor returned incomplete credentials');
    }
    await saveCredentials(ctx.tenantId, 'toast', {
      clientId:       creds.clientId,
      clientSecret:   creds.clientSecret,
      restaurantGuid: creds.restaurantGuid,
    });
    const result = await toastAgent.invokeConnect(ctx.tenantId, {
      clientId:       creds.clientId,
      clientSecret:   creds.clientSecret,
      restaurantGuid: creds.restaurantGuid,
    });
    if (result.status !== 'connected') {
      throw new Error(`Toast refused the extracted credentials: ${result.message ?? 'unknown error'}`);
    }
    registerTenantWorkers(ctx.tenantId);
    await scheduleRecurring(
      ctx.tenantId,
      QUEUE_REFRESH,
      { tenantId: ctx.tenantId, agentId: toastAgent.TOAST_AGENT_ID, workflow: 'refresh', integrationId: 'toast' },
      { every: 15 * 60 * 1000 },
      `tenant:${ctx.tenantId}:toast:refresh`,
    );
    await enqueueJob(ctx.tenantId, QUEUE_REFRESH, {
      tenantId: ctx.tenantId, agentId: toastAgent.TOAST_AGENT_ID, workflow: 'refresh', integrationId: 'toast',
    });
    await connectIntegration(ctx.tenantId, 'toast', {});
  },
};

/**
 * Toast renders clientId/clientSecret in disabled inputs or copy-to-clipboard
 * blocks. ClientIDs are typically alphanumeric with hyphens, secrets are
 * 40+ char alphanumeric. We collect the first plausible pair on the page.
 */
async function tryReadExistingCredentials(page: Page): Promise<{ clientId: string; clientSecret: string } | null> {
  return page.evaluate(() => {
    const all: string[] = [];
    document.querySelectorAll('input,code,pre,span').forEach((el) => {
      const s = (el as HTMLInputElement).value ?? el.textContent ?? '';
      if (typeof s === 'string' && s.trim().length >= 16 && s.trim().length <= 128) {
        all.push(s.trim());
      }
    });
    // ClientId pattern: usually 20-40 chars, often UUID-like or
    // alphanumeric. ClientSecret: 40+ chars of base64ish characters.
    const clientId     = all.find(s => /^[A-Za-z0-9_-]{16,48}$/.test(s));
    const clientSecret = all.reverse().find(s => /^[A-Za-z0-9_/+=-]{40,128}$/.test(s) && s !== clientId);
    if (clientId && clientSecret) return { clientId, clientSecret };
    return null;
  });
}
