/**
 * Document Chat — endpoints powering the Drive agent's three-pane UX:
 *   files list / search   →  GET  /api/agents/google_drive/files/(recent|search)
 *   raw bytes (viewer)    →  GET  /api/agents/google_drive/files/:id/raw
 *   text (LLM context)    →  GET  /api/agents/google_drive/files/:id/text
 *   chat with files       →  POST /api/agents/google_drive/chat
 *
 * The chat endpoint inlines every open file's text into the system prompt
 * with Anthropic prompt-caching so multi-turn conversations about the same
 * files don't re-pay tokens. Streams SSE just like /api/chat.
 *
 * All file fetches go through the per-tenant mcp-google-drive runtime, so
 * AP-02 (per-tenant isolation) is preserved — there is no path through
 * this module that can pull files for a different tenant.
 */

import { createRequire } from 'node:module';
import type { Express, Request, Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { google } from 'googleapis';
import { tenantIdFromSession, type TenantId } from '../core/types/branded.js';
import { callToolForTenant, readTenantMcporterConfig } from '../core/agents/mcp.js';
import { requireAuthApi } from '../core/middleware.js';

// pdf-parse is a CommonJS package. Load via createRequire so we don't
// fight the ESM/CJS interop layer. Lazy-loaded on first use to keep boot fast.
const _require = createRequire(import.meta.url);
let _pdfParse: ((buf: Buffer) => Promise<{ text: string; numpages: number; info: any }>) | null = null;
function getPdfParse() {
  if (!_pdfParse) _pdfParse = _require('pdf-parse');
  return _pdfParse!;
}

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const GDRIVE_SERVER = 'google_drive';
// Per-document text cap to keep system prompts sane. 1M-context Claude can
// take far more, but inlining a 50-page PDF on every chat turn is wasteful.
// We truncate + label so the LLM knows it's truncated.
const MAX_CHARS_PER_FILE = 120_000;

// ---------------------------------------------------------------------------
// Helpers — extract MCP results, fetch through the tenant's Drive token
// ---------------------------------------------------------------------------

function unwrapMcpJson<T = unknown>(raw: any): T | null {
  if (!raw || !Array.isArray(raw.content)) return null;
  for (const part of raw.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      try { return JSON.parse(part.text) as T; }
      catch { continue; }
    }
  }
  return null;
}

/**
 * Sentinel error so callers can render a "reconnect Drive" affordance
 * instead of a raw fs ENOENT or generic 500.
 */
class DriveNotRegisteredError extends Error {
  constructor() { super('drive_not_registered'); }
}

async function tenantDriveAccessToken(tenantId: TenantId): Promise<string> {
  let cfg: { mcpServers?: Record<string, any> };
  try {
    cfg = await readTenantMcporterConfig(tenantId);
  } catch (err: any) {
    // ENOENT = mcporter.json never written for this tenant; treat as
    // "not registered" rather than a server fault.
    if (err?.code === 'ENOENT') throw new DriveNotRegisteredError();
    throw err;
  }
  const tok = (cfg.mcpServers?.[GDRIVE_SERVER] as any)?.env?.GDRIVE_ACCESS_TOKEN as string | undefined;
  if (!tok) throw new DriveNotRegisteredError();
  return tok;
}

function driveClient(token: string) {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: token });
  return google.drive({ version: 'v3', auth });
}

interface DriveFileMeta {
  id:           string;
  name:         string;
  mimeType:     string;
  size?:        string;
  modifiedTime?: string;
  webViewLink?: string;
}

async function getFileMeta(tenantId: TenantId, fileId: string): Promise<DriveFileMeta> {
  const token = await tenantDriveAccessToken(tenantId);
  const drive = driveClient(token);
  const r = await drive.files.get({
    fileId,
    fields: 'id,name,mimeType,size,modifiedTime,webViewLink',
  });
  return r.data as DriveFileMeta;
}

/**
 * Fetch raw bytes for a Drive file. Used by the in-browser PDF viewer.
 * Google-native types (Docs/Sheets/Slides) are exported to PDF so they
 * still render in the same viewer.
 */
async function getFileBytes(tenantId: TenantId, fileId: string): Promise<{ bytes: Buffer; mimeType: string; name: string }> {
  const token = await tenantDriveAccessToken(tenantId);
  const drive = driveClient(token);
  const meta  = await getFileMeta(tenantId, fileId);
  const mime  = meta.mimeType ?? 'application/octet-stream';

  // Google-native types: export to PDF for the in-browser viewer.
  // (Sheets exports as PDF too, which is fine for a "view" experience —
  // for "chat with this", we use the text path that exports CSV instead.)
  const pdfExportTypes: Record<string, string> = {
    'application/vnd.google-apps.document':     'application/pdf',
    'application/vnd.google-apps.spreadsheet':  'application/pdf',
    'application/vnd.google-apps.presentation': 'application/pdf',
    'application/vnd.google-apps.drawing':      'application/pdf',
  };
  if (pdfExportTypes[mime]) {
    const r = await drive.files.export(
      { fileId, mimeType: pdfExportTypes[mime] },
      { responseType: 'arraybuffer' },
    );
    return { bytes: Buffer.from(r.data as any), mimeType: pdfExportTypes[mime], name: meta.name + '.pdf' };
  }

  // Direct download.
  const r = await drive.files.get(
    { fileId, alt: 'media' as any },
    { responseType: 'arraybuffer' },
  );
  return { bytes: Buffer.from(r.data as any), mimeType: mime, name: meta.name };
}

/**
 * Extract text content suitable for an LLM context. Different mime types
 * need different paths:
 *   text/* + JSON / XML / YAML  →  raw bytes interpreted as utf-8
 *   Google Docs                  →  export to text/plain
 *   Google Sheets                →  export to text/csv (preserves grid)
 *   Google Slides                →  export to text/plain
 *   application/pdf              →  pdf-parse on the bytes
 *   anything else                →  null + reason
 *
 * Truncates to MAX_CHARS_PER_FILE with a clear marker so the LLM knows.
 */
async function getFileText(tenantId: TenantId, fileId: string): Promise<{
  ok:         true;
  text:       string;
  truncated:  boolean;
  meta:       DriveFileMeta;
} | {
  ok:         false;
  reason:     string;
  meta:       DriveFileMeta;
}> {
  const token = await tenantDriveAccessToken(tenantId);
  const drive = driveClient(token);
  const meta  = await getFileMeta(tenantId, fileId);
  const mime  = meta.mimeType ?? '';

  let text = '';
  try {
    if (mime === 'application/vnd.google-apps.document') {
      const r = await drive.files.export({ fileId, mimeType: 'text/plain' }, { responseType: 'text' });
      text = String(r.data ?? '');
    } else if (mime === 'application/vnd.google-apps.spreadsheet') {
      const r = await drive.files.export({ fileId, mimeType: 'text/csv' }, { responseType: 'text' });
      text = String(r.data ?? '');
    } else if (mime === 'application/vnd.google-apps.presentation') {
      const r = await drive.files.export({ fileId, mimeType: 'text/plain' }, { responseType: 'text' });
      text = String(r.data ?? '');
    } else if (mime === 'application/pdf') {
      const r = await drive.files.get({ fileId, alt: 'media' as any }, { responseType: 'arraybuffer' });
      const parsed = await getPdfParse()(Buffer.from(r.data as any));
      text = parsed.text;
    } else if (
      mime.startsWith('text/')
      || mime === 'application/json'
      || mime === 'application/xml'
      || mime === 'application/javascript'
      || mime === 'application/x-yaml'
    ) {
      const r = await drive.files.get({ fileId, alt: 'media' as any }, { responseType: 'text' });
      text = String(r.data ?? '');
    } else {
      return { ok: false, reason: `Cannot extract text from ${mime}. Open the file in Drive to view it.`, meta };
    }
  } catch (err: any) {
    return { ok: false, reason: `Drive returned an error reading the file: ${err?.message ?? err}`, meta };
  }

  const truncated = text.length > MAX_CHARS_PER_FILE;
  if (truncated) {
    text = text.slice(0, MAX_CHARS_PER_FILE)
      + `\n\n[Truncated at ${MAX_CHARS_PER_FILE.toLocaleString()} chars — file is longer; ask follow-ups about specific sections to dig deeper.]`;
  }
  return { ok: true, text, truncated, meta };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function attachDocumentChatRoutes(app: Express): void {
  // ── files list (recent) ──────────────────────────────────────────────────
  app.get('/api/agents/google_drive/files/recent', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    const limit = Math.min(Number(req.query.limit) || 30, 100);
    try {
      // Cheap pre-flight: confirms mcporter.json + token before we hand
      // off to mcporter (which would surface a vague stdio error).
      await tenantDriveAccessToken(tenantId);
      const raw = await callToolForTenant(tenantId, GDRIVE_SERVER, 'list_files', { limit });
      return res.json({ files: unwrapMcpJson<any[]>(raw) ?? [] });
    } catch (err: any) {
      if (err instanceof DriveNotRegisteredError) return res.status(409).json(driveNotRegisteredBody());
      return res.status(500).json({ error: err?.message ?? 'Failed to list files' });
    }
  });

  // ── files search ─────────────────────────────────────────────────────────
  app.get('/api/agents/google_drive/files/search', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    const q = String(req.query.q ?? '').trim();
    if (!q) return res.json({ files: [] });
    // Default to a "fuzzy" full-text + name search, AND skip trashed.
    // We let the user pass a raw `?raw=1&q=...` to use Drive's q= directly
    // (advanced power-user mode). 'mimeType: foo' shorthand also routes raw.
    const isRaw = req.query.raw === '1' || /[:=']/.test(q);
    const query = isRaw
      ? `${q} and trashed = false`
      : `(name contains '${q.replace(/'/g, "\\'")}' or fullText contains '${q.replace(/'/g, "\\'")}') and trashed = false`;
    try {
      await tenantDriveAccessToken(tenantId);
      const raw = await callToolForTenant(tenantId, GDRIVE_SERVER, 'search_files', { query, limit: 50 });
      return res.json({ files: unwrapMcpJson<any[]>(raw) ?? [] });
    } catch (err: any) {
      if (err instanceof DriveNotRegisteredError) return res.status(409).json(driveNotRegisteredBody());
      return res.status(500).json({ error: err?.message ?? 'Search failed' });
    }
  });

  // ── raw bytes for the in-browser viewer ──────────────────────────────────
  app.get('/api/agents/google_drive/files/:id/raw', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    try {
      const { bytes, mimeType, name } = await getFileBytes(tenantId, req.params.id);
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${name.replace(/"/g, '')}"`);
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.send(bytes);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message ?? 'Failed to fetch file' });
    }
  });

  // ── extracted text for LLM / preview ─────────────────────────────────────
  app.get('/api/agents/google_drive/files/:id/text', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    try {
      const r = await getFileText(tenantId, req.params.id);
      return res.json(r);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message ?? 'Failed to extract text' });
    }
  });

  // ── chat with N files in context ─────────────────────────────────────────
  app.post('/api/agents/google_drive/chat', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    const { message, history = [], openFileIds = [] } = (req.body ?? {}) as {
      message:      string;
      history?:     Array<{ role: 'user' | 'assistant'; content: string }>;
      openFileIds?: string[];
    };
    if (!message?.trim()) return res.status(400).json({ error: 'message required' });

    // SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);

    try {
      // Pull text for each open file in parallel.
      const fileBlocks = await Promise.all(
        openFileIds.slice(0, 8).map(async (id) => {
          const r = await getFileText(tenantId, id);
          if (r.ok) {
            return `<file id="${r.meta.id}" name="${escapeXmlAttr(r.meta.name)}" mimeType="${r.meta.mimeType}"${r.truncated ? ' truncated="true"' : ''}>\n${r.text}\n</file>`;
          }
          return `<file id="${r.meta.id}" name="${escapeXmlAttr(r.meta.name)}" mimeType="${r.meta.mimeType}" extractError="${escapeXmlAttr(r.reason)}" />`;
        }),
      );

      const systemDocBlock = fileBlocks.length > 0
        ? `The user currently has ${fileBlocks.length} file(s) open in the document viewer. Always cite which file you\'re referring to (by name, not id). If the user\'s question requires a file they haven\'t opened, say so clearly and suggest searching.\n\n${fileBlocks.join('\n\n')}`
        : 'The user has not opened any files yet. If they ask about a specific document, suggest they open it in the viewer first or run a search.';

      // Anthropic prompt-caching: cache the doc block + the static persona
      // so subsequent turns about the same files only re-pay output tokens.
      // The SDK's TS types lag the runtime feature, so we cast.
      const stream = anthropic.messages.stream({
        model: 'claude-sonnet-4-6',
        max_tokens: 4096,
        temperature: 0.2,
        system: [
          {
            type:          'text',
            text:          'You are the Drive document agent. You help the user understand, compare, summarise, and act on the documents they have open in the viewer. Lead with the answer; cite the file name in brackets when relevant.',
          },
          {
            type:          'text',
            text:          systemDocBlock,
            cache_control: { type: 'ephemeral' },
          } as any,
        ],
        messages: [
          ...history.map((h) => ({ role: h.role, content: h.content })),
          { role: 'user' as const, content: message },
        ],
      });

      let full = '';
      for await (const ev of stream) {
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          full += ev.delta.text;
          send({ type: 'text_delta', delta: ev.delta.text });
        }
      }
      send({ type: 'done', full_text: full });
    } catch (err: any) {
      send({ type: 'error', message: err?.message ?? 'Chat failed' });
    }
    res.end();
  });
}

function escapeXmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function driveNotRegisteredBody() {
  return {
    error:    'drive_not_registered',
    message:  'Google Drive isn\'t registered for this tenant yet (or the token cache was wiped).',
    next:     'Click Reconnect — Contra will refresh your Google token and re-register Drive without re-OAuth.',
    reconnectPath: '/api/integrations/google_drive/connect',
  };
}
