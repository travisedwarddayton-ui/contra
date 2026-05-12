/**
 * browser-cloud — provider-agnostic interface for "remote browser" sessions.
 *
 * Used by integrations whose API-auth flow needs the user to log in to the
 * provider with their regular credentials (e.g. Holded — has no OAuth, only
 * API keys, and we want to spare the user from finding/copying them). The
 * agent runs server-side Playwright against a real Chromium running here;
 * the user sees + interacts with the browser via a popup that streams
 * frames over WebSocket and forwards input back.
 *
 * Current implementation: Browserless v1 (open-source, FOSS, runs in our
 * docker-compose as the `browserless` service). The interface is kept
 * provider-agnostic so we can swap to Browserbase / Steel Cloud / Anchor
 * Browser later by changing one config.
 *
 * Architecture choice (2026-05-07): Steel was the first pick (self-hosted,
 * built-in live view) but its `fingerprint-generator` package fails on
 * ARM64 ("Failed to generate a consistent fingerprint after 10 attempts").
 * Browserless v1 launches reliably on ARM64; we provide our own live-view
 * streaming on top of its CDP endpoint.
 */

import type { Browser } from 'playwright-core';

export interface BrowserSession {
  /** Opaque id so callers can refer to the session without holding the Browser. */
  sessionId:    string;
  /** Playwright Browser handle, ready to context.newPage(). */
  browser:      Browser;
  /** When the session was created — for idle reaping. */
  createdAt:    number;
  /** Tenant + integration the session was started for (audit / per-tenant cleanup). */
  tenantId:     string;
  integrationId: string;
  /**
   * True when `browser` is a CDP-connected handle to the user's *real,
   * locally-running* Chrome (provider = local-cdp). The dispatcher uses
   * this to suppress operations that are safe-for-Browserless but
   * destructive-for-real-Chrome:
   *   - DO NOT addInitScript / prepareContext (would alter every tab the
   *     user has open in their default profile until disconnect)
   *   - DO NOT rehydrate stored cookies (would inject Contra-managed
   *     cookies into the user's real profile)
   *   - DO NOT persistTenantBrowser cookies (would exfiltrate the user's
   *     real Google / provider cookies to a Contra-managed file)
   *   - DO NOT close the default context on teardown (would close every
   *     tab the user has open in their personal browser)
   * Absent / false → the Browserless flow, where the entire context is
   * disposable and all the above operations are correct.
   */
  isLocalUserBrowser?: boolean;
  /**
   * Pages this provider opened on the user's behalf. teardown() closes
   * only these (not the surrounding context, which belongs to the user).
   * Populated by the dispatcher (remote-browser.ts) right after newPage.
   */
  ownedPageIds?: Set<string>;
}

export interface BrowserCloudProvider {
  /**
   * Create a new browser session. Returns a Playwright Browser handle the
   * caller can use to open pages. The handle remains valid until close().
   */
  create(opts: {
    tenantId:      string;
    integrationId: string;
  }): Promise<BrowserSession>;

  /** Look up a session by id (returns null if expired / closed). */
  get(sessionId: string): BrowserSession | null;

  /** Close + dispose. Idempotent. */
  close(sessionId: string): Promise<void>;

  /** All currently-open sessions for a tenant — used for cleanup on disconnect. */
  listForTenant(tenantId: string): BrowserSession[];
}

let _provider: BrowserCloudProvider | null = null;

export function setBrowserCloudProvider(p: BrowserCloudProvider): void {
  _provider = p;
}

export function getBrowserCloud(): BrowserCloudProvider {
  if (!_provider) throw new Error('browser-cloud provider not configured (call setBrowserCloudProvider at boot)');
  return _provider;
}
