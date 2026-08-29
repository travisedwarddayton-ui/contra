/**
 * browser-cloud — Browserless v1 (CDP) implementation.
 *
 * Each `create()` call connects Playwright to the Browserless container via
 * `chromium.connectOverCDP(BROWSERLESS_URL)`, which spawns an isolated
 * Chromium browser inside Browserless. The returned Browser handle is the
 * one the caller will use to open pages, screencast, and drive the agent
 * script.
 *
 * Sessions auto-reap after IDLE_MS of inactivity (the streaming endpoint
 * pings to keep them alive — see remote-browser routes in server.ts).
 */

import { chromium, type Browser } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import type { BrowserCloudProvider, BrowserSession } from './index.js';

// Read lazily at call time — module-load runs before dotenv populates env.
const browserlessUrl = () => process.env.BROWSERLESS_URL ?? 'ws://browserless:3000';
const IDLE_MS         = 10 * 60_000;   // 10 minutes — generous for slow logins / MFA prompts
const REAP_INTERVAL   = 60_000;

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
        void closeBrowserlessSession(s.sessionId);
      }
    }
  }, REAP_INTERVAL).unref();
}

async function createBrowserlessSession(opts: {
  tenantId:      string;
  integrationId: string;
}): Promise<BrowserSession> {
  startReaper();
  // connectOverCDP gives us a Browser whose pages we drive via Playwright;
  // the underlying Chromium runs in the browserless container.
  const browser: Browser = await chromium.connectOverCDP(browserlessUrl());
  const sessionId = randomUUID();
  const sess: InternalSession = {
    sessionId,
    browser,
    createdAt:     Date.now(),
    lastActivityAt: Date.now(),
    tenantId:      opts.tenantId,
    integrationId: opts.integrationId,
  };
  sessions.set(sessionId, sess);

  // Auto-reap if the underlying connection drops (browserless restart, etc.)
  browser.on('disconnected', () => {
    sessions.delete(sessionId);
  });

  return sess;
}

function getBrowserlessSession(sessionId: string): BrowserSession | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.lastActivityAt = Date.now();
  return s;
}

async function closeBrowserlessSession(sessionId: string): Promise<void> {
  const s = sessions.get(sessionId);
  if (!s) return;
  sessions.delete(sessionId);
  try { await s.browser.close(); } catch { /* already closed */ }
}

function listBrowserlessSessionsForTenant(tenantId: string): BrowserSession[] {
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

export const browserlessProvider: BrowserCloudProvider = {
  create:       createBrowserlessSession,
  get:          getBrowserlessSession,
  close:        closeBrowserlessSession,
  listForTenant: listBrowserlessSessionsForTenant,
};
