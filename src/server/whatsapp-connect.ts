/**
 * WhatsApp connect — SSE endpoint that streams QR codes to the wizard
 * while the user pairs their phone.
 *
 * Travis 2026-05-12: linked-device pairing, not WABA. The wizard opens
 * a connection to this endpoint; we render a QR via Baileys, stream it
 * to the wizard, and emit a 'connected' event the moment the user
 * scans it on their phone.
 *
 * Endpoints:
 *   GET /api/integrations/whatsapp/pair  (SSE)
 *     Stream: { type: 'qr', dataUrl }, { type: 'connected' }, { type: 'error', message }
 *     Each new QR (rotates every ~20s) emits another 'qr' event.
 *
 *   POST /api/integrations/whatsapp/disconnect
 *     Tears down the socket. Does NOT wipe the linked-device identity
 *     on disk — re-opening reuses the same device.
 *
 *   GET  /api/integrations/whatsapp/status
 *     Quick liveness probe — { state: 'connecting' | 'awaiting-qr' | 'connected' | 'disconnected' }
 */

import type { Express, Request } from 'express';
import { requireAuthApi } from '../core/middleware.js';
import { getOrCreateClient, type WhatsAppClient } from '../agents/whatsapp/client.js';
import { connectIntegration } from '../integrations/registry.js';

function tenantIdFromSession(req: Request): string {
  const t = (req as any).session?.user?.tenantId;
  if (!t) throw new Error('No tenant on session');
  return t;
}

export function attachWhatsAppConnectRoutes(app: Express): void {
  app.get('/api/integrations/whatsapp/pair', requireAuthApi, async (req, res) => {
    let tenantId: string;
    try { tenantId = tenantIdFromSession(req); }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);

    let client: WhatsAppClient;
    try {
      client = await getOrCreateClient(tenantId);
    } catch (err: any) {
      send({ type: 'error', message: err?.message ?? 'failed to start WhatsApp client' });
      res.end();
      return;
    }

    // If we're already connected, tell the wizard immediately + close.
    if (client.state === 'connected') {
      send({ type: 'connected' });
      res.end();
      return;
    }
    // If a QR is already on the screen (rotation in progress), replay it
    // so the wizard doesn't show a blank panel waiting for the next tick.
    if (client.latestQrDataUrl) {
      send({ type: 'qr', dataUrl: client.latestQrDataUrl });
    }

    const onQr        = (e: { dataUrl: string }) => send({ type: 'qr',        dataUrl: e.dataUrl });
    const onConnected = async () => {
      send({ type: 'connected' });
      // Register the integration so the sidebar surfaces a WhatsApp
      // agent. Idempotent — connectIntegration upserts.
      try { await connectIntegration(tenantId, 'whatsapp', {}); }
      catch (err) { console.error('[wa/pair] connectIntegration failed:', err); }
      cleanup();
      res.end();
    };
    const onError     = (e: any)  => send({ type: 'error', message: e?.err?.message ?? String(e?.err ?? 'unknown') });

    function cleanup() {
      client.events.off('qr', onQr);
      client.events.off('connected', onConnected);
      client.events.off('error', onError);
    }

    client.events.on('qr', onQr);
    client.events.on('connected', onConnected);
    client.events.on('error', onError);

    // If the wizard navigates away, stop spamming the dead response.
    req.on('close', () => {
      cleanup();
      // Note: we do NOT close the Baileys socket here. The user may
      // still complete the pairing on their phone after the wizard
      // closed; the socket persists, and a subsequent /status call
      // returns 'connected'.
    });
  });

  app.get('/api/integrations/whatsapp/status', requireAuthApi, async (req, res) => {
    let tenantId: string;
    try { tenantId = tenantIdFromSession(req); }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    try {
      const client = await getOrCreateClient(tenantId);
      res.json({ state: client.state });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'status check failed' });
    }
  });

  app.post('/api/integrations/whatsapp/disconnect', requireAuthApi, async (req, res) => {
    let tenantId: string;
    try { tenantId = tenantIdFromSession(req); }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    try {
      const client = await getOrCreateClient(tenantId);
      await client.close();
      res.json({ state: client.state });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'disconnect failed' });
    }
  });
}
