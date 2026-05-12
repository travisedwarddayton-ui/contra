/**
 * TurboTax agentic-login extractor.
 *
 * User flow:
 *   1. Click Connect on TurboTax in the wizard
 *   2. Popup opens a CDP-attached tab in the user's local browser at
 *      https://turbotax.intuit.com/ — same local-cdp path Holded uses.
 *   3. User signs in normally — Intuit ID, MFA, ID-verify quiz if
 *      triggered, all handled by the user in their own browser.
 *   4. Once URL leaves /login (or equivalent), the LangGraph at
 *      src/agents/turbotax/login-graph.ts takes over:
 *        • Locate the post-login dashboard
 *        • Discover available tax years
 *        • Per year, extract: return summary (AGI / tax / refund /
 *          filing status / dependents), schedules detail, current-year
 *          in-progress estimate, withholding + estimated-payment status
 *        • Persist canonicalised rows into per-tenant `tax_returns` Mongo
 *          collection
 *   5. register() registers the MCP server, marks connected, and the
 *      TurboTax agent surfaces in the sidebar.
 *
 * KEY DIFFERENCE FROM HOLDED
 * Holded yields an API key — a stable durable credential that the MCP
 * server uses to call api.holded.com on every read. TurboTax yields no
 * such credential (consumer product, no public API). Instead, the
 * LangGraph DOES the scraping during the agentic-login session and
 * persists the result. The MCP server then serves Contra-cached data,
 * NOT live TurboTax queries. "Refresh" means re-running this whole
 * agentic-login flow, which the user triggers explicitly.
 */

import type { Page } from 'playwright-core';
import type { AgenticLoginExtractor, ExtractorContext } from './types.js';
import { connectIntegration } from '../../integrations/registry.js';
import { registerTenantWorkers } from '../agents/workers.js';
import * as turbotaxAgent from '../../agents/turbotax/graph.js';
import { runTurbotaxExtractionGraph } from '../../agents/turbotax/login-graph.js';

const TURBOTAX_LOGIN_URL = 'https://turbotax.intuit.com/';

export const turbotaxExtractor: AgenticLoginExtractor = {
  id:        'turbotax',
  name:      'TurboTax',
  loginUrl:  TURBOTAX_LOGIN_URL,

  async isLoggedIn(page) {
    // Step 1 — domain check. TurboTax / Intuit auth bounces across a
    // few subdomains (accounts.intuit.com, mytt.intuit.com, oicustomer*).
    // We accept any *.intuit.com so we don't miss the post-auth bounce.
    const url = page.url();
    if (!/intuit\.com/.test(url)) return false;

    // Step 2 — URL deny-list. Covers Intuit's auth surface — login,
    // signin, sign-up, MFA, identity-verification quiz, password reset.
    // Conservative because Intuit moves these paths around.
    const AUTH_PATHS = /\/(signin|login|signup|register|create|recover|reset|verify|verification|mfa|2fa|otp|otc|challenge|identity|account-recovery)(\/|$|\?)/i;
    if (AUTH_PATHS.test(url)) return false;

    // Step 3 — DOM probe. Any visible password, OTP, or identity-quiz
    // input means we're still authenticating. Intuit's MFA also uses
    // a number-entry field with autocomplete=one-time-code; covered.
    const authInput = page.locator(
      [
        'input[type=password]:visible',
        'input[name=otp]:visible',
        'input[name=oneTimeCode]:visible',
        'input[name=verificationCode]:visible',
        'input[autocomplete=one-time-code]:visible',
        'input[inputmode=numeric][maxlength="6"]:visible',
      ].join(', '),
    ).first();
    const stillAuthing = await authInput.isVisible({ timeout: 500 }).catch(() => false);
    if (stillAuthing) return false;

    return true;
  },

  /**
   * Delegate to the LangGraph. The graph drives the scraping and
   * persists results to Mongo; the credentials we return here are
   * just a marker `{ status: 'authenticated', lastScrapeAt }` because
   * there is no durable API token to surface.
   */
  async extract(page: Page, ctx: ExtractorContext): Promise<Record<string, string>> {
    const result = await runTurbotaxExtractionGraph({ page, ctx });
    if (result.outcome !== 'extracted') {
      throw new Error(`TurboTax extraction failed (${result.reasonCode}): ${result.reason}`);
    }
    return {
      status:        'authenticated',
      lastScrapeAt:  new Date().toISOString(),
      yearsScraped:  String(result.yearsScraped),
    };
  },

  async register(_creds, ctx) {
    // No durable credential to save — the data itself is what we
    // persist, and the LangGraph already wrote it into the tenant
    // `tax_returns` collection during extract(). Register the MCP
    // server (which reads from that collection), enroll workers,
    // mark connected.
    const result = await turbotaxAgent.invokeConnect(ctx.tenantId);
    if (result.status !== 'connected') {
      throw new Error(`TurboTax connect graph refused: ${result.message ?? 'unknown error'}`);
    }
    registerTenantWorkers(ctx.tenantId);
    // No recurring refresh — TurboTax has no headless-friendly refresh
    // path (sessions expire, MFA gates, ToS). User re-clicks Connect
    // to refresh tax data. We may revisit with cookie-jar persistence
    // + headless retry in a future phase.
    await connectIntegration(ctx.tenantId, 'turbotax', {});
  },
};
