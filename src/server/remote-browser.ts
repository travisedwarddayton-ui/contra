/**
 * Remote-browser endpoints — backbone of the "agent fetches the API key for
 * the user" flow (Phase 3f).
 *
 * Three things wired here:
 *
 *   1. POST /api/integrations/:id/remote-browser/start
 *      Creates a remote-browser session for one integration (Holded today)
 *      and returns the popup URL the wizard should open.
 *
 *   2. GET /api/integrations/:id/remote-browser/:sessionId/status (SSE)
 *      Streams human-readable progress events to the popup ('awaiting-login',
 *      'creating-key', 'extracted', 'failed') so the popup can render copy.
 *
 *   3. WebSocket /api/integrations/:id/remote-browser/:sessionId/stream
 *      Bidirectional frame/input bridge:
 *        Server → Client   { type: 'frame',  data: <base64 jpeg>, w, h }
 *                          { type: 'navigated', url }
 *        Client → Server   { type: 'mousedown' | 'mouseup' | 'mousemove', x, y, button? }
 *                          { type: 'wheel', x, y, deltaX, deltaY }
 *                          { type: 'keydown' | 'keyup', key, code, modifiers? }
 *                          { type: 'input',  text }      // for IME / paste
 *      Frames come from Chromium's CDP `Page.startScreencast`. Inputs are
 *      replayed via Playwright's mouse/keyboard APIs so they behave just
 *      like a real user typing into the page.
 *
 * Per-tenant isolation: each session is keyed by tenantId at create time,
 * status / WS endpoints verify the requesting tenant matches before
 * acting (AP-02).
 */

import express, { type Express, type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Server as HttpServer } from 'node:http';
import type { CDPSession } from 'playwright-core';
import { tenantIdFromSession } from '../core/types/branded.js';
import { saveCredentials } from '../core/integration-credentials.js';
import { markConnected } from '../integrations/registry.js';
import {
  startSession,
  waitForLogin,
  extractApiKey,
  close as closeSession,
  type HoldedSessionHandle,
} from '../agents/holded/login-and-extract.js';
import * as holdedAgent from '../agents/holded/graph.js';
import { enqueueJob, scheduleRecurring, QUEUE_REFRESH } from '../core/queue/index.js';
import { registerTenantWorkers } from '../core/agents/workers.js';

// Holded is the only integration on this path today. Adding more (R365,
// Toast, Glovo) is a matter of branching here on `id` and reusing the same
// session/streaming machinery with a different login-and-extract module.
const SUPPORTED = new Set(['holded']);

interface SessionState {
  sessionId:    string;
  tenantId:     string;
  integrationId: string;
  handle:       HoldedSessionHandle;
  /** SSE clients subscribed to status events. */
  sseClients:   Set<Response>;
  /** Active CDP screencast session (per WS connection). */
  cdp:          CDPSession | null;
  status:       'awaiting-login' | 'streaming' | 'extracting' | 'extracted' | 'failed' | 'closed';
  /** Last status payload — replayed on new SSE clients so reconnects pick up where they were. */
  lastStatus:   { stage: string; message: string };
  /** True once we've started the waitForLogin → extractApiKey flow (idempotent guard). */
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
    if (!SUPPORTED.has(id)) {
      return res.status(400).json({ error: `Remote-browser flow not implemented for ${id}.` });
    }
    let tenantId: string;
    try { tenantId = tenantIdFromSession(req); }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    console.log(`[remote-browser/start] tenant=${tenantId} integration=${id} — creating session`);
    try {
      const handle = await startSession({ tenantId: tenantId as any });
      console.log(`[remote-browser/start] session=${handle.sessionId} created; navigated to Holded login`);
      const state: SessionState = {
        sessionId:     handle.sessionId,
        tenantId,
        integrationId: id,
        handle,
        sseClients:    new Set(),
        cdp:           null,
        status:        'awaiting-login',
        lastStatus:    { stage: 'awaiting-login', message: 'Sign in to Holded in the browser window above.' },
        extractionStarted: false,
      };
      states.set(handle.sessionId, state);

      // Pipe agent-emitted status events into the SSE broadcast.
      handle.events.on('status', (s: { stage: string; message: string }) => {
        console.log(`[remote-browser ${handle.sessionId.slice(0,8)}] status: ${s.stage} — ${s.message}`);
        broadcast(state, s);
      });

      return res.json({
        status:    'remote-browser-ready',
        sessionId: handle.sessionId,
        popupUrl:  `/remote-browser.html?integrationId=${encodeURIComponent(id)}&sessionId=${encodeURIComponent(handle.sessionId)}`,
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
    // Replay last status so the popup can pick up where it left off if it reconnects.
    res.write(`data: ${JSON.stringify(state.lastStatus)}\n\n`);

    req.on('close', () => {
      state.sseClients.delete(res);
    });
  });

  // ── Cancel / close ───────────────────────────────────────────────────────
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
  console.log(`[remote-browser ${sessionId.slice(0,8)}] WS connected — attaching CDP screencast`);
  state.status = 'streaming';

  const page = state.handle.page;
  let cdp: CDPSession;
  try {
    cdp = await page.context().newCDPSession(page);
    state.cdp = cdp;
  } catch (err: any) {
    console.error(`[remote-browser ${sessionId.slice(0,8)}] CDP init failed: ${err?.message ?? err}`);
    ws.close(1011, `cdp-init: ${err?.message ?? err}`);
    return;
  }

  // ── Outbound: Chromium screencast frames → client ─────────────────────
  cdp.on('Page.screencastFrame', async (frame: any) => {
    try {
      ws.send(JSON.stringify({ type: 'frame', data: frame.data, meta: frame.metadata }));
      await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
    } catch { /* client likely closed */ }
  });
  cdp.on('Page.frameNavigated', (ev: any) => {
    if (ev.frame?.parentId) return; // only main frame
    try { ws.send(JSON.stringify({ type: 'navigated', url: ev.frame.url })); } catch {/* ignore */}
  });

  await cdp.send('Page.enable');
  await cdp.send('Page.startScreencast', {
    format:        'jpeg',
    quality:       70,
    maxWidth:      1280,
    maxHeight:     800,
    everyNthFrame: 1,
  });
  console.log(`[remote-browser ${sessionId.slice(0,8)}] screencast started (1280x800 jpeg q=70); page url=${page.url()}`);

  // Tell the client the page's current URL up front.
  try { ws.send(JSON.stringify({ type: 'navigated', url: page.url() })); } catch { /* ignore */ }

  // ── Inbound: client input events → Playwright ─────────────────────────
  //
  // Keyboard model (matches the client, see public/remote-browser.html):
  //   { type: 'type',  text }    →  page.keyboard.insertText(text)
  //                                 actually inserts characters into the
  //                                 focused input. This is what makes
  //                                 typing work — keyboard.down/up alone
  //                                 only emit keydown/keyup events without
  //                                 inserting text.
  //   { type: 'press', key }     →  page.keyboard.press(key)
  //                                 'Tab' | 'Enter' | 'Backspace' |
  //                                 'Control+v' | 'Shift+ArrowDown' | …
  //
  // Mouse: down/up include x/y so we always re-position the cursor before
  // pressing. Otherwise quick pointer movements between down and up land
  // the click on the wrong element.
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
      // Don't tear down — user might have closed the tab and the agent
      // could still be mid-extraction. The reaper or explicit cancel
      // closes the underlying browser.
    })();
  });

  // ── Kick off the wait-for-login → extract pipeline (idempotent) ───────
  if (!state.extractionStarted) {
    state.extractionStarted = true;
    void runExtractionPipeline(state).catch((err) => {
      console.error('[remote-browser] extraction failed:', err?.message ?? err);
      state.status = 'failed';
      broadcast(state, { stage: 'failed', message: err?.message ?? 'Could not complete the connection.' });
    });
  }
}

// ---------------------------------------------------------------------------
// Extraction pipeline — runs once per session
// ---------------------------------------------------------------------------

async function runExtractionPipeline(state: SessionState): Promise<void> {
  await waitForLogin(state.handle);
  state.status = 'extracting';

  const apiKey = await extractApiKey(state.handle);

  // Persist + register the integration via the existing holded-agent path.
  await saveCredentials(state.tenantId, 'holded', { apiKey });
  const result = await holdedAgent.invokeConnect(state.tenantId as any, apiKey);
  if (result.status !== 'connected') {
    throw new Error(`Holded refused the extracted key: ${result.message ?? 'unknown error'}`);
  }
  registerTenantWorkers(state.tenantId as any);
  await scheduleRecurring(
    state.tenantId as any,
    QUEUE_REFRESH,
    { tenantId: state.tenantId as any, agentId: holdedAgent.HOLDED_AGENT_ID, workflow: 'refresh', integrationId: 'holded' },
    { every: 15 * 60 * 1000 },
    `tenant:${state.tenantId}:holded:refresh`,
  );
  await enqueueJob(state.tenantId as any, QUEUE_REFRESH, {
    tenantId: state.tenantId as any, agentId: holdedAgent.HOLDED_AGENT_ID, workflow: 'refresh', integrationId: 'holded',
  });
  await markConnected(state.tenantId, 'holded', {});

  state.status = 'extracted';
  broadcast(state, { stage: 'extracted', message: 'Connected. The agent will now keep your data in sync automatically.' });

  // Brief delay so the popup can render the success state before we
  // unilaterally close the browser.
  setTimeout(() => { void teardown(state); }, 1500);
}

async function teardown(state: SessionState): Promise<void> {
  if (state.status === 'closed') return;
  state.status = 'closed';
  try { if (state.cdp) await state.cdp.send('Page.stopScreencast').catch(() => {}); } catch { /* ignore */ }
  try { await closeSession(state.handle); } catch { /* ignore */ }
  states.delete(state.sessionId);
  for (const r of state.sseClients) { try { r.end(); } catch { /* ignore */ } }
}
