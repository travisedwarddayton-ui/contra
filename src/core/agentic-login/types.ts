/**
 * Shared types for the agentic-login flow.
 *
 * "Agentic login" is Contra's pattern for non-OAuth providers: the user
 * signs in to the provider in a popup window streamed from a server-side
 * Chromium, and the agent script takes over after login to extract API
 * credentials from the provider's UI. The user never sees / handles
 * API keys.
 *
 * One module per provider implements AgenticLoginExtractor and registers
 * itself at server boot (see src/core/agentic-login/index.ts). Adding a
 * new provider is a single file: define loginUrl + isLoggedIn +
 * extract + register, register at boot, the popup + WS streaming +
 * dispatcher all already exist.
 */

import type { Page, BrowserContext } from 'playwright-core';
import type { TenantId } from '../types/branded.js';

export interface ExtractorContext {
  /** Tenant the credentials will be stored against. */
  tenantId: TenantId;
  /** Emit human-readable progress so the popup's status pane stays informative. */
  emit:     (stage: string, message: string) => void;
}

export interface AgenticLoginExtractor {
  /** Integration id matching the catalog entry (e.g. 'holded', 'toast'). */
  id: string;
  /** Human label for status copy ("Sign in to <name>…"). */
  name: string;
  /**
   * 'extract' (default): the standard wait-for-login → extract → register
   *   pipeline. Used by every real provider.
   * 'primer': open the popup at loginUrl and *do nothing else*. The user
   *   signs into whatever accounts they want; the session stays alive
   *   until they click Done; teardown persists cookies via the same
   *   browser-state.json the real extractors share. Used to pre-seed the
   *   tenant's cookie jar with Google accounts so future Connect flows
   *   show the full account picker on first paint.
   */
  mode?: 'extract' | 'primer';
  /** Where to navigate the user. The popup waits on this URL until the user signs in. */
  loginUrl: string;
  /**
   * Optional context-level init script (stealth shim). Runs before any page
   * script on every navigation in the context. Used to mask bot-detection
   * signals (navigator.webdriver, plugins, languages, …).
   */
  contextInit?: string;
  /**
   * Heuristic to detect login completion. Receives the live Page (not just
   * the URL) so extractors can combine URL checks with DOM probes — the
   * URL alone is unreliable across multi-step auth flows (MFA / 2FA /
   * verify / challenge pages can live under arbitrary paths). Polled by
   * the dispatcher; once it resolves true, extract() runs.
   *
   * Implementations should:
   *   - reject any URL on the auth domain that hosts a login or
   *     verification step (deny-list URLs and DOM-probe for password /
   *     OTP / code inputs)
   *   - return true only once the page is unambiguously authenticated
   */
  isLoggedIn(page: Page): boolean | Promise<boolean>;
  /**
   * Run after isLoggedIn returns true. Free to navigate further (e.g. to a
   * "Settings → API" subpage), interact with the DOM, and read out
   * credentials. Returned object is passed to register() below.
   */
  extract(page: Page, ctx: ExtractorContext): Promise<Record<string, string>>;
  /**
   * Persist the credentials + register the integration with the rest of
   * Contra (mcp server in mcporter.json, BullMQ refresh, markConnected, …).
   * Implementations typically delegate to the existing per-provider agent's
   * invokeConnect.
   */
  register(creds: Record<string, string>, ctx: ExtractorContext): Promise<void>;
  /** Optional context wiring (cookies, headers) before navigation. Most providers don't need this. */
  prepareContext?(context: BrowserContext): Promise<void>;
}
