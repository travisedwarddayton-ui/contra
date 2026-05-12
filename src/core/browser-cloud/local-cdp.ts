/**
 * browser-cloud — local-cdp implementation.
 *
 * Why this exists
 * ---------------
 * Browserless spawns a *fresh* Chromium per session, with no cookies.
 * That means every agentic login (Holded, Toast, …) makes the user
 * re-enter their Google credentials when the provider redirects to
 * "Sign in with Google", because the Browserless Chromium has no
 * Google session. The cookie-primer mitigates this but still requires
 * one re-login per tenant.
 *
 * local-cdp connects Playwright to the user's *real, locally-running*
 * Chrome over CDP (Chrome DevTools Protocol). The user launches Chrome
 * once with `--remote-debugging-port=9222` (see scripts/launch-chrome-cdp.sh).
 * That browser already holds the user's Google session (and any provider
 * sessions they've used before), so "Sign in with Google" is a single
 * click — Contra never sees the password and the user never re-types it.
 * Works on any Chromium-based browser (Brave, Chrome, Edge, Arc, …) —
 * see scripts/launch-browser-cdp.sh.
 *
 * Network
 * -------
 * The Contra Node.js process runs inside `contra-contra-1`. The user's
 * Chrome is on the host. We reach it via `host.docker.internal:9222`.
 *
 * Mac/Windows Docker Desktop: `host.docker.internal` resolves
 * automatically.
 * Linux: docker-compose.yml has `extra_hosts: ["host.docker.internal:host-gateway"]`
 * on the contra service to provide the same mapping.
 *
 * Safety contract
 * ---------------
 * Every session we return is flagged `isLocalUserBrowser: true`. The
 * dispatcher (src/server/remote-browser.ts) consults that flag to skip
 * the four operations that are safe-for-Browserless but
 * destructive-for-real-Chrome (stealth shim install, cookie rehydrate,
 * cookie persist, context teardown — see BrowserSession.isLocalUserBrowser
 * doc for the full list). close() in this provider only `browser.close()`s,
 * which on a connectOverCDP handle is a *disconnect* (does not kill the
 * user's Chrome — verified in Playwright docs).
 *
 * Selection
 * ---------
 * Set BROWSER_SOURCE=local-cdp in .env to activate (see server.ts).
 * Default remains Browserless until the user runs the launcher.
 */

import { chromium, type Browser } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { BrowserCloudProvider, BrowserSession } from './index.js';

const LOCAL_CDP_URL = process.env.LOCAL_CDP_URL ?? 'http://host.docker.internal:9222';

/**
 * Resolve the CDP HTTP endpoint to a *concrete WebSocket URL* the
 * container can actually dial. There are two host-routing pitfalls we
 * need to bypass before Playwright sees the URL:
 *
 *   1. IPv6 ENETUNREACH. Docker Desktop registers both A and AAAA
 *      records for host.docker.internal, but only the IPv4 path is
 *      routable from the container to the host. Playwright's CDP
 *      transport (undici/ws) does NOT honour --dns-result-order, so it
 *      picks the AAAA record and ENETUNREACHes before any Chrome
 *      connection is attempted.
 *
 *   2. Chrome publishes ws://127.0.0.1:9222/devtools/browser/<id> in
 *      /json/version. That 127.0.0.1 is the *host's* loopback, but
 *      from inside the container it points at the container's OWN
 *      loopback (no Chrome there). Playwright follows the published
 *      URL verbatim and the ws-connect fails.
 *
 * Workaround: we do the /json/version GET ourselves over the IPv4
 * host, parse the webSocketDebuggerUrl, rewrite host+port to point
 * back at the reachable IPv4 address, and hand Playwright the final
 * ws:// URL. connectOverCDP accepts ws:// URLs and skips its own
 * discovery step in that case.
 *
 * The HTTP fetch with `Host: <ipv4>:9222` passes Chrome's
 * DNS-rebinding protection (literal IPs are accepted; host.docker.internal
 * is not — that one returns 500).
 */
async function resolveCdpWebSocketUrl(rawUrl: string): Promise<string> {
  let u: URL;
  try { u = new URL(rawUrl); }
  catch { throw new Error(`local-cdp: malformed LOCAL_CDP_URL: ${rawUrl}`); }

  // If the user already pointed us at a ws:// URL, trust them.
  if (u.protocol === 'ws:' || u.protocol === 'wss:') return rawUrl;

  // Step 1: IPv4-pin the hostname.
  if (!/^[0-9.]+$/.test(u.hostname) && !/^\[.+\]$/.test(u.hostname)) {
    const { address } = await dnsLookup(u.hostname, { family: 4 });
    u.hostname = address;
  }

  // Step 2: ask Chrome for its WS endpoint, using the IPv4 host so the
  // Host header passes the rebinding check.
  const versionUrl = new URL('/json/version', u).toString();
  const res = await fetch(versionUrl);
  if (!res.ok) {
    throw new Error(`local-cdp: /json/version returned ${res.status} from ${versionUrl}`);
  }
  const data = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!data.webSocketDebuggerUrl) {
    throw new Error(`local-cdp: /json/version response missing webSocketDebuggerUrl`);
  }

  // Step 3: rewrite host/port on the published ws URL — Chrome will
  // have said 127.0.0.1 which is wrong from inside the container.
  const wsUrl = new URL(data.webSocketDebuggerUrl);
  wsUrl.hostname = u.hostname;
  wsUrl.port     = u.port;
  return wsUrl.toString();
}
const IDLE_MS       = 10 * 60_000;     // 10 minutes — generous for slow logins / MFA prompts
const REAP_INTERVAL = 60_000;

interface InternalSession extends BrowserSession {
  /** Bumped by streaming + extractor on every interaction. */
  lastActivityAt: number;
}

const sessions = new Map<string, InternalSession>();

let reaperStarted = false;
function startReaper() {
  if (reaperStarted) return;
  reaperStarted = true;
  setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (now - s.lastActivityAt > IDLE_MS) {
        void closeLocalCdpSession(s.sessionId);
      }
    }
  }, REAP_INTERVAL).unref();
}

async function createLocalCdpSession(opts: {
  tenantId:      string;
  integrationId: string;
}): Promise<BrowserSession> {
  startReaper();
  let resolvedUrl: string;
  try {
    resolvedUrl = await resolveCdpWebSocketUrl(LOCAL_CDP_URL);
  } catch (err: any) {
    throw new Error(
      `local-cdp: could not discover WebSocket endpoint from ${LOCAL_CDP_URL}. ` +
      `Launch your browser with --remote-debugging-port=9222 first ` +
      `(scripts/launch-browser-cdp.sh). Underlying error: ${err?.message ?? err}`,
    );
  }
  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(resolvedUrl);
  } catch (err: any) {
    // Most likely cause: the user hasn't launched Chrome with the debug
    // flag yet, or Docker Desktop's host.docker.internal mapping isn't
    // live. Surface a clean, actionable message so the popup status pane
    // tells them what to do. Include the resolved (IPv4) URL we actually
    // tried so DNS-vs-routing confusion is easy to diagnose.
    throw new Error(
      `local-cdp: could not connect to ${LOCAL_CDP_URL} (resolved → ${resolvedUrl}). ` +
      `Launch your browser with --remote-debugging-port=9222 first ` +
      `(scripts/launch-browser-cdp.sh). Underlying error: ${err?.message ?? err}`,
    );
  }
  const sessionId = randomUUID();
  const sess: InternalSession = {
    sessionId,
    browser,
    createdAt:          Date.now(),
    lastActivityAt:     Date.now(),
    tenantId:           opts.tenantId,
    integrationId:      opts.integrationId,
    isLocalUserBrowser: true,
    ownedPageIds:       new Set<string>(),
  };
  sessions.set(sessionId, sess);

  // If the user quits Chrome, our CDP connection drops — reap the session
  // so a subsequent connect attempt re-tries from scratch instead of
  // handing out a dead handle.
  browser.on('disconnected', () => {
    sessions.delete(sessionId);
  });

  return sess;
}

function getLocalCdpSession(sessionId: string): BrowserSession | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.lastActivityAt = Date.now();
  return s;
}

async function closeLocalCdpSession(sessionId: string): Promise<void> {
  const s = sessions.get(sessionId);
  if (!s) return;
  sessions.delete(sessionId);
  // browser.close() on a connectOverCDP-returned handle is a *disconnect*,
  // not a kill — the user's Chrome keeps running. Documented Playwright
  // behaviour: "Disconnects Playwright from the browser, but leaves the
  // browser process running." That's exactly what we want.
  try { await s.browser.close(); } catch { /* already disconnected */ }
}

function listLocalCdpSessionsForTenant(tenantId: string): BrowserSession[] {
  return Array.from(sessions.values()).filter(s => s.tenantId === tenantId);
}

/**
 * Bump the activity timer manually — called from the WebSocket handler when
 * a frame is sent / an input event is received, so an actively-used session
 * never gets reaped while the user is mid-login.
 */
export function touchSession(sessionId: string): void {
  const s = sessions.get(sessionId);
  if (s) s.lastActivityAt = Date.now();
}

export const localCdpProvider: BrowserCloudProvider = {
  create:        createLocalCdpSession,
  get:           getLocalCdpSession,
  close:         closeLocalCdpSession,
  listForTenant: listLocalCdpSessionsForTenant,
};
