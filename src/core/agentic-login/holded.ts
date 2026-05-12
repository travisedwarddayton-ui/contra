/**
 * Holded agentic-login extractor.
 *
 * User flow:
 *   1. Click Connect on Holded in the wizard
 *   2. Popup opens with https://app.holded.com/login streamed from Browserless
 *   3. User signs in normally — handles captcha / 2FA themselves
 *   4. Once URL leaves /login, extract() delegates to the LangGraph at
 *      src/agents/holded/login-graph.ts which:
 *      - Navigates to https://app.holded.com/api (with legacy fallbacks)
 *      - Looks for an existing "Contra" key first (avoid duplicates)
 *      - If none, opens the create dialog, names it, saves, reads the
 *        new key from the DOM, verifies non-empty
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
import { runHoldedLoginExtractionGraph } from '../../agents/holded/login-graph.js';
import { runHoldedIngestion } from '../../agents/holded/ingestion-graph.js';

const HOLDED_LOGIN_URL = 'https://app.holded.com/login';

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

  /**
   * Delegate to the LangGraph at src/agents/holded/login-graph.ts.
   *
   * Per Travis's "workflows shall be LangGraph too" standing rule, the
   * sequential body that used to live here is now a typed state machine
   * with explicit fail-closed transitions and a `reusedExistingKey`
   * defect-fix (the original promise to "look for an existing API key
   * first" was finally implemented inside the graph).
   *
   * The AgenticLoginExtractor contract is unchanged — the dispatcher in
   * src/server/remote-browser.ts still calls extract() and gets back
   * `{ apiKey }` (or a thrown error). The LangGraph is an implementation
   * detail behind this shim.
   */
  async extract(page: Page, ctx: ExtractorContext): Promise<Record<string, string>> {
    const result = await runHoldedLoginExtractionGraph({ page, ctx, keyName: 'Contra' });
    if (result.outcome !== 'extracted' || !result.apiKey) {
      throw new Error(`Holded API key extraction failed (${result.reasonCode}): ${result.reason}`);
    }
    return { apiKey: result.apiKey };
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

    // Kick off the tiered IngestionGraph in the background. Non-blocking
    // per Travis's directive — the agent appears in the sidebar
    // immediately; the IngestionGraph advances connected_integrations
    // .ingestionStatus through pending → summary_ready → complete as
    // data lands in Mongo + FalkorDB. The chat path reads that status
    // and adapts its answer if the user chats before complete.
    runHoldedIngestion(ctx.tenantId).catch((err) => {
      console.error(`[holded-ingest] background ingestion threw for tenant ${ctx.tenantId}:`, err?.message ?? err);
    });
  },
};

// Helpers (navigateToApiKeysPage / findApiFrame / waitForNewKey / is404)
// moved to src/agents/holded/login-graph.ts where the workflow lives.
// The extractor delegates to that LangGraph via extract() above — this
// file is now a thin AgenticLoginExtractor adapter.

