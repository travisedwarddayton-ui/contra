/**
 * Remote-browser endpoints — generic dispatcher for the agentic-login
 * flow (Phase 3f / refactored Phase 3g).
 *
 * Each non-OAuth integration ships an AgenticLoginExtractor module
 * (src/core/agentic-login/<id>.ts) registered at boot. This module:
 *   POST /api/integrations/:id/remote-browser/start
 *     → looks up the extractor by id
 *     → opens its loginUrl in a Browserless-backed Chromium
 *     → returns { sessionId, popupUrl } for the popup to embed
 *   GET  /api/integrations/:id/remote-browser/:sessionId/status (SSE)
 *     → progress events emitted by the extractor (navigating, creating-key,
 *        extracted, failed)
 *   WS   /api/integrations/:id/remote-browser/:sessionId/stream
 *     → bidirectional CDP screencast frames + input events
 *
 * Pipeline (started lazily when the WS first connects):
 *   1. wait until extractor.isLoggedIn(page.url()) returns true
 *      (typically the user finishes signing in, completes 2FA, etc.)
 *   2. extractor.extract(page) reads / creates credentials
 *   3. extractor.register(creds) persists them and brings the integration
 *      online via mcporter / BullMQ / markConnected
 *   4. broadcast 'extracted' → popup self-closes → wizard refreshes
 *
 * Per-tenant: each session is keyed by tenantId at create time, all
 * status / WS endpoints verify the requesting tenant matches before
 * acting (AP-02).
 */

import express, { type Express, type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Server as HttpServer } from 'node:http';
import type { CDPSession, BrowserContext, Page } from 'playwright-core';
import { tenantIdFromSession, type TenantId } from '../core/types/branded.js';
import { getBrowserCloud, type BrowserSession } from '../core/browser-cloud/index.js';
import {
  getExtractor,
  type AgenticLoginExtractor,
  type ExtractorContext,
} from '../core/agentic-login/index.js';
import {
  rehydrateTenantBrowser,
  persistTenantBrowser,
} from '../core/browser-cloud/browser-state.js';

const POLL_LOGIN_MS    = 1_000;
const LOGIN_TIMEOUT_MS = 8 * 60_000;     // 8 minutes — generous for MFA / captcha
const VIEWPORT         = { width: 1280, height: 800 };

interface SessionState {
  sessionId:    string;
  tenantId:     TenantId;
  integrationId: string;
  extractor:    AgenticLoginExtractor;
  browserSession: BrowserSession;
  page:         Page;
  /** SSE clients subscribed to status events. */
  sseClients:   Set<Response>;
  /** Active CDP screencast session (per WS connection). */
  cdp:          CDPSession | null;
  status:       'awaiting-login' | 'streaming' | 'extracting' | 'extracted' | 'failed' | 'closed';
  /** Last status payload — replayed on new SSE clients so reconnects pick up where they were. */
  lastStatus:   { stage: string; message: string };
  /** True once we've started the waitForLogin → extract pipeline (idempotent guard). */
  extractionStarted: boolean;
}

const states = new Map<string, SessionState>();

function broadcast(state: SessionState, payload: { stage: string; message: string }) {
  state.lastStatus = payload;
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of state.sseClients) {
    try { res.write(data); } catch { /* client gone */ }
  }
}

function authorizedTenantOrNull(req: Request, sessionId: string): string | null {
  const state = states.get(sessionId);
  if (!state) return null;
  let callerTenantId: string;
  try { callerTenantId = tenantIdFromSession(req); }
  catch { return null; }
  return callerTenantId === state.tenantId ? state.tenantId : null;
}

// ---------------------------------------------------------------------------
// Express routes
// ---------------------------------------------------------------------------

export function attachRemoteBrowserRoutes(app: Express): void {
  // ── Start ────────────────────────────────────────────────────────────────
  app.post('/api/integrations/:id/remote-browser/start', express.json(), async (req, res) => {
    const { id } = req.params;
    const extractor = getExtractor(id);
    if (!extractor) {
      return res.status(400).json({ error: `Agentic login not implemented for ${id}.` });
    }
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    console.log(`[remote-browser/start] tenant=${tenantId} integration=${id} — creating session`);
    try {
      const cloud = getBrowserCloud();
      const browserSession = await cloud.create({ tenantId, integrationId: id });
      const isLocal = !!browserSession.isLocalUserBrowser;

      // Use the existing default context. For Browserless this is a fresh
      // throwaway profile; for local-cdp this is the user's REAL Chrome
      // default profile carrying their Google session — so we MUST NOT
      // mutate it (stealth shim, cookie injection, prepareContext) or
      // we'd be modifying the user's personal browser.
      const context: BrowserContext = browserSession.browser.contexts()[0]
        ?? await browserSession.browser.newContext();
      if (!isLocal) {
        if (extractor.contextInit) {
          await context.addInitScript({ content: extractor.contextInit });
        }
        if (extractor.prepareContext) await extractor.prepareContext(context);

        // Rehydrate Google / provider session cookies from prior sessions so
        // "Sign in with Google" shows every account the user has previously
        // used in any agentic-login window for this tenant. First run is a
        // no-op (returns 0 injected). Skipped for local-cdp because the
        // user's real Chrome already has its own cookie jar — and any
        // Contra-managed cookies we inject would conflict / overwrite it.
        const { injected } = await rehydrateTenantBrowser(tenantId, context);
        if (injected > 0) {
          console.log(`[remote-browser/start] tenant=${tenantId} rehydrated ${injected} cookies from prior sessions`);
        }
      } else {
        console.log(`[remote-browser/start] tenant=${tenantId} local-cdp — skipping stealth/prepare/rehydrate (user's real Chrome)`);
      }

      const page = await context.newPage();
      if (!isLocal) {
        // Setting the viewport on the user's real browser would resize one
        // of their tabs to 1280x800 — annoying. Their Chrome window is
        // already the size they want; leave it alone.
        await page.setViewportSize(VIEWPORT);
      }
      await page.goto(extractor.loginUrl, { waitUntil: 'load', timeout: 30_000 });

      console.log(`[remote-browser/start] session=${browserSession.sessionId} created; navigated to ${extractor.loginUrl}`);

      const state: SessionState = {
        sessionId:     browserSession.sessionId,
        tenantId,
        integrationId: id,
        extractor,
        browserSession,
        page,
        sseClients:    new Set(),
        cdp:           null,
        status:        'awaiting-login',
        lastStatus:    { stage: 'awaiting-login', message: `Sign in to ${extractor.name} in this window — your password is typed directly into ${extractor.name}, never seen by Contra.` },
        extractionStarted: false,
      };
      states.set(browserSession.sessionId, state);

      const primerSuffix = extractor.mode === 'primer' ? '&mode=primer' : '';
      return res.json({
        status:    'remote-browser-ready',
        sessionId: browserSession.sessionId,
        popupUrl:  `/remote-browser.html?integrationId=${encodeURIComponent(id)}&sessionId=${encodeURIComponent(browserSession.sessionId)}&name=${encodeURIComponent(extractor.name)}${primerSuffix}`,
      });
    } catch (err: any) {
      console.error(`[remote-browser/start] FAILED tenant=${tenantId} integration=${id}: ${err?.message ?? err}`);
      return res.status(500).json({ error: err.message || 'Failed to start remote browser session' });
    }
  });

  // ── SSE status stream ────────────────────────────────────────────────────
  app.get('/api/integrations/:id/remote-browser/:sessionId/status', (req, res) => {
    const { sessionId } = req.params;
    const tenantId = authorizedTenantOrNull(req, sessionId);
    if (!tenantId) return res.status(404).json({ error: 'Session not found' });
    const state = states.get(sessionId)!;

    res.set({
      'Content-Type':       'text/event-stream',
      'Cache-Control':      'no-cache, no-transform',
      'Connection':         'keep-alive',
      'X-Accel-Buffering':  'no',
    });
    res.flushHeaders();
    state.sseClients.add(res);
    res.write(`data: ${JSON.stringify(state.lastStatus)}\n\n`);

    req.on('close', () => {
      state.sseClients.delete(res);
    });
  });

  // ── Cancel ───────────────────────────────────────────────────────────────
  app.post('/api/integrations/:id/remote-browser/:sessionId/cancel', async (req, res) => {
    const { sessionId } = req.params;
    const tenantId = authorizedTenantOrNull(req, sessionId);
    if (!tenantId) return res.status(404).json({ error: 'Session not found' });
    const state = states.get(sessionId)!;
    await teardown(state);
    res.json({ ok: true });
  });
}

// ---------------------------------------------------------------------------
// WebSocket bridge
// ---------------------------------------------------------------------------

export function attachRemoteBrowserWs(httpServer: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const url = req.url || '';
    const m = url.match(/^\/api\/integrations\/([^/]+)\/remote-browser\/([^/]+)\/stream$/);
    if (!m) { socket.destroy(); return; }
    const [, , sessionId] = m;
    if (!states.has(sessionId)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket as any, head, (ws) => onConnection(ws, sessionId));
  });
}

async function onConnection(ws: WebSocket, sessionId: string): Promise<void> {
  const state = states.get(sessionId);
  if (!state) { ws.close(); return; }
  console.log(`[remote-browser ${sessionId.slice(0,8)}] WS connected — attaching CDP screencast (${state.integrationId})`);
  state.status = 'streaming';

  const page = state.page;
  let cdp: CDPSession;
  try {
    cdp = await page.context().newCDPSession(page);
    state.cdp = cdp;
  } catch (err: any) {
    console.error(`[remote-browser ${sessionId.slice(0,8)}] CDP init failed: ${err?.message ?? err}`);
    ws.close(1011, `cdp-init: ${err?.message ?? err}`);
    return;
  }

  cdp.on('Page.screencastFrame', async (frame: any) => {
    try {
      ws.send(JSON.stringify({ type: 'frame', data: frame.data, meta: frame.metadata }));
      await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
    } catch { /* client likely closed */ }
  });
  cdp.on('Page.frameNavigated', (ev: any) => {
    if (ev.frame?.parentId) return;
    try { ws.send(JSON.stringify({ type: 'navigated', url: ev.frame.url })); } catch {/* ignore */}
  });

  await cdp.send('Page.enable');
  await cdp.send('Page.startScreencast', {
    format:        'jpeg',
    quality:       70,
    maxWidth:      VIEWPORT.width,
    maxHeight:     VIEWPORT.height,
    everyNthFrame: 1,
  });
  console.log(`[remote-browser ${sessionId.slice(0,8)}] screencast started; page url=${page.url()}`);

  try { ws.send(JSON.stringify({ type: 'navigated', url: page.url() })); } catch { /* ignore */ }

  // Inbound: client input events → Playwright (insertText for typed text,
  // press for special keys; mousedown/up include x/y to keep clicks aligned).
  ws.on('message', async (msg) => {
    let ev: any;
    try { ev = JSON.parse(msg.toString()); } catch { return; }
    try {
      switch (ev.type) {
        case 'mousemove':
          await page.mouse.move(ev.x, ev.y);
          break;
        case 'mousedown':
          await page.mouse.move(ev.x, ev.y);
          await page.mouse.down({ button: ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left' });
          break;
        case 'mouseup':
          if (typeof ev.x === 'number' && typeof ev.y === 'number') {
            await page.mouse.move(ev.x, ev.y);
          }
          await page.mouse.up({ button: ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left' });
          break;
        case 'click':
          await page.mouse.click(ev.x, ev.y, { button: ev.button === 2 ? 'right' : 'left' });
          break;
        case 'wheel':
          await page.mouse.wheel(ev.deltaX || 0, ev.deltaY || 0);
          break;
        case 'type':
          if (typeof ev.text === 'string' && ev.text.length > 0) {
            await page.keyboard.insertText(ev.text);
          }
          break;
        case 'press':
          if (typeof ev.key === 'string' && ev.key.length > 0) {
            await page.keyboard.press(ev.key);
          }
          break;
      }
    } catch { /* drop bad input */ }
  });

  ws.on('close', () => {
    void (async () => {
      try { await cdp.send('Page.stopScreencast').catch(() => {}); } catch { /* ignore */ }
      state.cdp = null;
    })();
  });

  // Kick off the wait-for-login → extract pipeline (idempotent).
  if (!state.extractionStarted) {
    state.extractionStarted = true;
    void runExtractionPipeline(state).catch((err) => {
      console.error(`[remote-browser ${sessionId.slice(0,8)}] extraction failed: ${err?.message ?? err}`);
      state.status = 'failed';
      broadcast(state, { stage: 'failed', message: err?.message ?? `Could not complete the connection.` });
      // Reap the browser session after a brief delay so the popup has
      // time to flush the SSE error message before its own auto-close.
      // Without this, failed sessions would linger until the idle reaper
      // took them at 10 min — wasting Browserless capacity.
      setTimeout(() => { void teardown(state); }, 5000);
    });
  }
}

// ---------------------------------------------------------------------------
// Extraction pipeline — runs once per session
// ---------------------------------------------------------------------------

async function runExtractionPipeline(state: SessionState): Promise<void> {
  const ctx: ExtractorContext = {
    tenantId: state.tenantId,
    emit: (stage, message) => {
      console.log(`[remote-browser ${state.sessionId.slice(0,8)}] ${stage}: ${message}`);
      broadcast(state, { stage, message });
    },
  };

  // Primer mode (e.g. Google account primer): no extraction, no register,
  // no auto-teardown. The session lives until the user clicks "Done" in
  // the popup, which calls the cancel endpoint → teardown →
  // persistTenantBrowser saves cookies for the tenant. That's the whole
  // point — populate the jar so future real Connect flows see all the
  // user's Google accounts in the picker.
  if (state.extractor.mode === 'primer') {
    broadcast(state, {
      stage:   'primer-ready',
      message: `Sign into the ${state.extractor.name} accounts you want available for future Connect flows. Click Done when finished.`,
    });
    return;
  }

  await waitForLogin(state);
  state.status = 'extracting';

  const creds = await state.extractor.extract(state.page, ctx);
  await state.extractor.register(creds, ctx);

  state.status = 'extracted';
  broadcast(state, { stage: 'extracted', message: `Connected. Contra will keep your ${state.extractor.name} data in sync automatically.` });

  // Tight delay — the user can see the integration appear in the sidebar
  // as success feedback; lingering on a "Connected." popup screencast is
  // visual noise (especially in local-cdp mode where they can already
  // see their real browser). 1500ms → 400ms means the popup blinks
  // success and disappears, surfacing the actual outcome (agent on the
  // dash) faster.
  setTimeout(() => { void teardown(state); }, 400);
}

async function waitForLogin(state: SessionState): Promise<void> {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  // We require the URL to be stable AND isLoggedIn=true across two
  // consecutive polls before declaring login complete. Without this,
  // a brief flicker through a non-auth URL during a redirect chain
  // (e.g. password → /post-auth → /verify for MFA → /dashboard) would
  // race extract() onto the wrong page and trash the user's MFA flow.
  let lastUrl: string | null = null;
  let consecutive = 0;

  while (Date.now() < deadline) {
    let url: string;
    try { url = state.page.url(); }
    catch { throw new Error('Browser session closed unexpectedly.'); }

    let loggedIn = false;
    try { loggedIn = await Promise.resolve(state.extractor.isLoggedIn(state.page)); }
    catch (err: any) { console.warn(`[remote-browser ${state.sessionId.slice(0,8)}] isLoggedIn threw: ${err?.message ?? err}`); }

    if (loggedIn && url === lastUrl) {
      consecutive += 1;
      if (consecutive >= 2) {
        broadcast(state, { stage: 'detecting', message: `Login detected — fetching your ${state.extractor.name} credentials.` });
        return;
      }
    } else {
      consecutive = loggedIn ? 1 : 0;
      lastUrl = url;
    }
    await new Promise(r => setTimeout(r, POLL_LOGIN_MS));
  }
  throw new Error('Timed out waiting for login (8 min). Close the popup and try again.');
}

async function teardown(state: SessionState): Promise<void> {
  if (state.status === 'closed') return;
  state.status = 'closed';
  try { if (state.cdp) await state.cdp.send('Page.stopScreencast').catch(() => {}); } catch { /* ignore */ }

  const isLocal = !!state.browserSession.isLocalUserBrowser;
  if (!isLocal) {
    // Browserless path: the entire context is a throwaway profile we
    // created — snapshot cookies BEFORE closing it so future Connect flows
    // can rehydrate, then nuke the context.
    try {
      const { saved, skipped } = await persistTenantBrowser(state.tenantId, state.page.context());
      if (saved > 0 || skipped > 0) {
        console.log(`[remote-browser ${state.sessionId.slice(0,8)}] persisted ${saved} cookies (dropped ${skipped} non-Google) for tenant=${state.tenantId}`);
      }
    } catch (err: any) {
      console.warn(`[remote-browser ${state.sessionId.slice(0,8)}] persistTenantBrowser failed: ${err?.message ?? err}`);
    }
    try { await state.page.context().close(); } catch { /* ignore */ }
  } else {
    // local-cdp path: the context is the user's REAL Chrome default
    // profile, holding every tab they have open. Closing it would close
    // their browser. Persisting its cookies would exfiltrate their real
    // Google session to a Contra-managed file. Neither is acceptable —
    // we close ONLY the tab we opened and leave Chrome untouched.
    try { await state.page.close(); } catch { /* already closed */ }
  }

  try { await getBrowserCloud().close(state.browserSession.sessionId); } catch { /* ignore */ }
  states.delete(state.sessionId);
  for (const r of state.sseClients) { try { r.end(); } catch { /* ignore */ } }
}
