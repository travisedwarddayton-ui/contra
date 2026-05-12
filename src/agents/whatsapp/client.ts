/**
 * Per-tenant Baileys WhatsApp linked-device client.
 *
 * Travis 2026-05-12: "you took the wrong approach for WhatsApp
 * integration. You can link WhatsApp as another device". This module
 * implements the Linked Device path — Baileys speaks the WhatsApp Web
 * multi-device protocol via raw WebSocket. The user scans a QR code we
 * render in the wizard; we become a virtual device on their personal
 * WhatsApp account and receive messages in real time.
 *
 * One Baileys socket per tenant. The socket emits:
 *   - 'connection.update' with `qr` field — render this as a QR for the
 *     user; rotates every ~20s until they scan.
 *   - 'connection.update' with `connection: 'open'` — they scanned and
 *     paired; we're live.
 *   - 'messages.upsert' — incoming + outgoing messages; we persist each
 *     into the per-tenant `whatsapp_messages` collection and embed.
 *
 * Session state is stored on disk under WHATSAPP_SESSION_DIR/<tenantId>/.
 * Baileys' useMultiFileAuthState writes a directory of small JSON files
 * (auth creds, prekeys) — this is the linked-device "device key" you
 * lose if you wipe the directory (and have to re-pair).
 *
 * Why a singleton per tenant: Baileys sockets are stateful — pairing
 * once + maintaining a live connection is the whole product. The
 * connect endpoint calls getOrCreateClient(tenantId); subsequent calls
 * reuse the existing socket.
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  type WASocket,
  type ConnectionState,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode';
import { getTenantDb } from '../../core/db/mongo.js';
import { generateEmbedding } from '../../core/embeddings.js';
import { pickEmbeddingModel } from '../../core/embeddings/policy.js';
import type { CanonicalWhatsAppMessage } from '../../core/canonical/whatsapp.js';

const SESSION_ROOT = process.env.WHATSAPP_SESSION_DIR ?? '/data/whatsapp-sessions';

/** What a connected client exposes to the rest of the platform. */
export interface WhatsAppClient {
  tenantId: string;
  /** Event surface — qr / connected / disconnected / messages-upserted. */
  events:   EventEmitter;
  /** Current connection state. */
  state:    'awaiting-qr' | 'connecting' | 'connected' | 'disconnected';
  /** Most recent QR data URL emitted (null once paired). */
  latestQrDataUrl: string | null;
  /** Cleanly close the socket. Doesn't wipe the session — re-opening
   *  reuses the same linked-device identity. */
  close():  Promise<void>;
}

const clients = new Map<string, WhatsAppClient>();

/**
 * Idempotent entry. Returns the existing client for this tenant if one
 * is already running; otherwise spawns a fresh socket. The caller
 * subscribes to client.events for QR + connection lifecycle.
 */
export async function getOrCreateClient(tenantId: string): Promise<WhatsAppClient> {
  const existing = clients.get(tenantId);
  if (existing) return existing;

  const sessionDir = join(SESSION_ROOT, tenantId);
  await mkdir(sessionDir, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const events = new EventEmitter();
  // Allow many listeners — the connect endpoint subscribes per request,
  // the ingestion loop subscribes once, future agents may subscribe too.
  events.setMaxListeners(50);

  let sock: WASocket = makeWASocket({
    version,
    auth: authState,
    // No in-process logger output — Baileys is chatty. Caller can wire
    // a real pino instance via env if they want trace logging.
    printQRInTerminal: false,
    // Browser tuple shown in the user's Linked Devices list. Identifies
    // Contra so the user can tell which device this is.
    browser: ['Contra', 'Chrome', '1.0.0'],
  });

  const client: WhatsAppClient = {
    tenantId,
    events,
    state: 'connecting',
    latestQrDataUrl: null,
    async close() {
      try { sock.end(undefined); } catch { /* socket may already be torn down */ }
      clients.delete(tenantId);
      client.state = 'disconnected';
      events.emit('disconnected', { reason: 'manual' });
    },
  };
  clients.set(tenantId, client);

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update: Partial<ConnectionState>) => {
    if (update.qr) {
      // Render the raw QR string to a data URL the front-end can drop
      // straight into an <img src>. Margin=1 keeps the QR compact;
      // width=320 gives the user a comfortably-scannable target.
      try {
        const dataUrl = await qrcode.toDataURL(update.qr, { margin: 1, width: 320 });
        client.latestQrDataUrl = dataUrl;
        client.state = 'awaiting-qr';
        events.emit('qr', { dataUrl });
      } catch (err) {
        events.emit('error', { phase: 'qr-render', err });
      }
    }
    if (update.connection === 'open') {
      client.state = 'connected';
      client.latestQrDataUrl = null;
      events.emit('connected', { jid: sock.user?.id ?? null });
    }
    if (update.connection === 'close') {
      const code = (update.lastDisconnect?.error as any)?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      client.state = 'disconnected';
      events.emit('disconnected', { code, shouldReconnect });
      // Drop from the registry so the next getOrCreateClient call spins
      // a fresh socket if needed. The auth files on disk are retained,
      // so re-pair only happens if Baileys signals loggedOut.
      clients.delete(tenantId);
    }
  });

  sock.ev.on('messages.upsert', async (m) => {
    // Both inbound (others → us) and outbound (us → others, via the
    // user's phone) flow through here. We persist everything; the
    // direction is derived from `key.fromMe`.
    try {
      for (const msg of m.messages) {
        const canonical = toCanonical(msg);
        if (!canonical) continue;
        await persistAndEmbed(tenantId, canonical);
      }
      events.emit('messages-upserted', { count: m.messages.length });
    } catch (err: any) {
      events.emit('error', { phase: 'persist', err: err?.message ?? String(err) });
    }
  });

  return client;
}

// ── Mongo persistence + embedding ────────────────────────────────────────

async function persistAndEmbed(tenantId: string, msg: CanonicalWhatsAppMessage): Promise<void> {
  const db = await getTenantDb(tenantId);
  await db.collection('whatsapp_messages').updateOne(
    { messageId: msg.messageId },
    { $set: msg },
    { upsert: true },
  );
  // Embed asynchronously — short bodies are noise on RAG so skip
  // single-word reactions and link-only forwards.
  if (msg.body && msg.body.length >= 8) {
    try {
      const model = pickEmbeddingModel('whatsapp'); // → voyage-3-lite per policy
      const embedding = await generateEmbedding(msg.body, { model });
      await db.collection('whatsapp_messages').updateOne(
        { messageId: msg.messageId },
        { $set: { embedding, embeddingModel: model, embeddedAt: new Date() } },
      );
    } catch {
      // Embedding failure is non-fatal — the row is still queryable
      // by chatId/sentAt, just not by semantic similarity.
    }
  }
}

function toCanonical(raw: any): CanonicalWhatsAppMessage | null {
  if (!raw?.key?.id || !raw?.key?.remoteJid) return null;
  const messageId = String(raw.key.id);
  const chatId    = String(raw.key.remoteJid);
  const fromMe    = !!raw.key.fromMe;
  // Baileys returns timestamps as Long. Coerce safely.
  const tsSec     = Number(raw.messageTimestamp ?? 0);
  if (!Number.isFinite(tsSec) || tsSec <= 0) return null;

  // Body extraction — WhatsApp message has many shapes. We rank-select
  // the most-likely text source. Media / interactive / template
  // messages get a stub body; the raw type is preserved.
  const m = raw.message ?? {};
  const body =
    m.conversation                                ??
    m.extendedTextMessage?.text                   ??
    m.imageMessage?.caption                       ??
    m.videoMessage?.caption                       ??
    m.documentMessage?.caption                    ??
    m.documentWithCaptionMessage?.message?.documentMessage?.caption ??
    '';
  const type: CanonicalWhatsAppMessage['type'] =
      m.conversation || m.extendedTextMessage ? 'text'
    : m.imageMessage    ? 'image'
    : m.videoMessage    ? 'video'
    : m.audioMessage    ? 'audio'
    : m.documentMessage ? 'document'
    : m.stickerMessage  ? 'sticker'
    : m.locationMessage ? 'location'
    : m.contactsArrayMessage || m.contactMessage ? 'contacts'
    : m.templateMessage ? 'template'
    : m.interactiveMessage || m.buttonsMessage || m.listMessage ? 'interactive'
    : 'unknown';

  return {
    messageId,
    chatId,
    direction:   fromMe ? 'outbound' : 'inbound',
    fromPhone:   fromMe ? (raw.key.participant ?? chatId) : chatId,
    toPhone:     fromMe ? chatId : 'me',
    contactName: typeof raw.pushName === 'string' ? raw.pushName : null,
    body:        String(body),
    type,
    mediaRef:    null, // Media download is a follow-up; URL needs decryption.
    sentAt:      new Date(tsSec * 1000),
    deliveredAt: null,
    readAt:      null,
    status:      fromMe ? 'sent' : 'received',
    errorCode:   null,
  };
}

/** Test-only: peek inside without triggering a connect. Used by tests
 *  that want to verify the module loaded cleanly without standing up
 *  a real socket. */
export function _hasClient(tenantId: string): boolean { return clients.has(tenantId); }
