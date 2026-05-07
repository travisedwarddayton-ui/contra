/**
 * mcp-google-drive — self-hosted MCP server for Google Drive.
 *
 * Wraps Google Drive API v3 behind MCP. Stdio transport, spawned per-call
 * by mcporter; receives a fresh access_token via env (`GDRIVE_ACCESS_TOKEN`).
 * Per-tenant isolation is enforced by Contra before spawn — this server
 * has no tenant concept and does no token refresh of its own.
 *
 * Required scope on the token: `https://www.googleapis.com/auth/drive.readonly`
 * (read paths) or `https://www.googleapis.com/auth/drive.file` (read+write
 * for Contra-created files).
 *
 * Tools:
 *   list_files     — recent files / folder contents
 *   search_files   — Drive `q=` query syntax (e.g. mimeType='application/pdf')
 *   get_file       — metadata for one file
 *   download_file  — fetch text content (txt/md/csv/json) or export
 *                    Google Docs/Sheets/Slides as text/csv. PDFs return
 *                    the webViewLink (LLM cannot consume binary).
 *
 * Run:
 *   GDRIVE_ACCESS_TOKEN=<oauth-access-token> node dist/mcp-servers/google-drive/server.js
 *
 * mcporter config (per-tenant, written by gdrive-agent):
 *   {
 *     "mcpServers": {
 *       "google_drive": {
 *         "command": "node",
 *         "args":    ["dist/mcp-servers/google-drive/server.js"],
 *         "env":     { "GDRIVE_ACCESS_TOKEN": "ya29...." }
 *       }
 *     }
 *   }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { google } from 'googleapis';
import { z } from 'zod';

function accessToken(): string {
  const t = process.env.GDRIVE_ACCESS_TOKEN;
  if (!t) throw new Error('GDRIVE_ACCESS_TOKEN environment variable is required');
  return t;
}

function driveClient() {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken() });
  return google.drive({ version: 'v3', auth });
}

/**
 * Translate Google API errors into something the LLM can do something
 * useful with. The most common one users hit is the 403 "API not enabled"
 * — Google's error body includes the project-specific enablement URL,
 * which we surface as a structured field so the LLM (and the user) get
 * a clickable next step instead of "an error occurred".
 *
 * We always return a normal MCP content response (rather than throwing)
 * because Anthropic tool errors get wrapped into opaque text — a clean
 * structured payload reads much better.
 */
function googleApiErrorToMcpContent(err: any): { content: Array<{ type: 'text'; text: string }> } {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  const msg    = String(err?.message ?? err?.response?.data?.error?.message ?? err);
  // Google embeds the per-project enablement URL in the error message:
  //   "Google Drive API has not been used in project 12345 before or
  //    it is disabled. Enable it by visiting
  //    https://console.developers.google.com/apis/api/drive.googleapis.com/overview?project=12345"
  const enableMatch = msg.match(/https:\/\/console\.[^\s)]+/);
  const enableUrl   = enableMatch ? enableMatch[0] : null;

  if (status === 403 && /has not been used|is disabled|API has not been enabled/i.test(msg)) {
    return { content: [{ type: 'text', text: JSON.stringify({
      error:    'drive_api_not_enabled',
      message:  'Google Drive API is not enabled in this Google Cloud project. The OAuth token has the drive.readonly scope but the API itself needs a one-time enable.',
      enableUrl,
      next:     'Visit the enableUrl, click Enable, wait ~30 seconds, then retry. No re-OAuth needed.',
    }, null, 2) }] };
  }
  if (status === 401 || /invalid_grant|expired/i.test(msg)) {
    return { content: [{ type: 'text', text: JSON.stringify({
      error:   'token_expired_or_revoked',
      message: 'The Google access token is invalid or revoked. Reconnect the Google account in Contra.',
    }, null, 2) }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify({
    error:   'drive_api_error',
    status,
    message: msg.slice(0, 500),
  }, null, 2) }] };
}

const server = new McpServer({
  name: 'mcp-google-drive',
  version: '0.1.0',
});

// ---- list_files -----------------------------------------------------------

server.registerTool(
  'list_files',
  {
    title: 'List Google Drive files',
    description:
      'List the user\'s files. Defaults to recent files modified in the last 30 days. ' +
      'Use search_files for filters; this is the "what\'s here lately" view.',
    inputSchema: {
      limit:    z.number().int().min(1).max(100).optional().describe('Max files (default 25, max 100).'),
      orderBy:  z.string().optional().describe('Sort order, e.g. "modifiedTime desc" (default), "name", "createdTime desc".'),
      folderId: z.string().optional().describe('Restrict to one folder by id.'),
    },
  },
  async ({ limit, orderBy, folderId }) => {
    try {
      const drive = driveClient();
      const q: string[] = ['trashed = false'];
      if (folderId) q.push(`'${folderId}' in parents`);
      const r = await drive.files.list({
        q:        q.join(' and '),
        pageSize: limit ?? 25,
        orderBy:  orderBy ?? 'modifiedTime desc',
        fields:   'files(id,name,mimeType,size,modifiedTime,createdTime,owners,webViewLink,iconLink,parents)',
      });
      return { content: [{ type: 'text', text: JSON.stringify(r.data.files ?? []) }] };
    } catch (err) { return googleApiErrorToMcpContent(err); }
  },
);

// ---- search_files ---------------------------------------------------------

server.registerTool(
  'search_files',
  {
    title: 'Search Google Drive with the q= syntax',
    description:
      'Search files using Drive\'s native q= query language. Common patterns: ' +
      "  mimeType='application/pdf'                              (only PDFs) " +
      "  fullText contains 'invoice'                             (text search across content + name) " +
      "  name contains 'menu' and modifiedTime > '2024-01-01'    (name + date) " +
      "  trashed = false and 'me' in owners                      (owned by user). " +
      'See https://developers.google.com/drive/api/guides/search-files for the full syntax.',
    inputSchema: {
      query: z.string().describe('Drive q= query string. Examples above.'),
      limit: z.number().int().min(1).max(100).optional().describe('Max results (default 25).'),
    },
  },
  async ({ query, limit }) => {
    try {
      const drive = driveClient();
      const r = await drive.files.list({
        q:        query,
        pageSize: limit ?? 25,
        orderBy:  'modifiedTime desc',
        fields:   'files(id,name,mimeType,size,modifiedTime,createdTime,owners,webViewLink,iconLink,parents)',
      });
      return { content: [{ type: 'text', text: JSON.stringify(r.data.files ?? []) }] };
    } catch (err) { return googleApiErrorToMcpContent(err); }
  },
);

// ---- get_file -------------------------------------------------------------

server.registerTool(
  'get_file',
  {
    title: 'Get a single Google Drive file\'s metadata',
    description: 'Fetch metadata for a specific file id. For content, use download_file.',
    inputSchema: {
      fileId: z.string().describe('Drive file id.'),
    },
  },
  async ({ fileId }) => {
    try {
      const drive = driveClient();
      const r = await drive.files.get({
        fileId,
        fields: 'id,name,mimeType,size,modifiedTime,createdTime,owners,webViewLink,iconLink,parents,description',
      });
      return { content: [{ type: 'text', text: JSON.stringify(r.data) }] };
    } catch (err) { return googleApiErrorToMcpContent(err); }
  },
);

// ---- download_file --------------------------------------------------------

server.registerTool(
  'download_file',
  {
    title: 'Read the contents of a Google Drive file',
    description:
      'Returns the file body as text when possible. ' +
      'Plain-text files (txt/md/csv/json/html/etc) come through directly. ' +
      'Google Docs are exported as text/plain. Sheets as text/csv. Slides as text/plain. ' +
      'Binary files (PDF, images, video) return webViewLink only — the LLM should ' +
      'either cite the link or use search_files to find a text alternative.',
    inputSchema: {
      fileId: z.string().describe('Drive file id.'),
    },
  },
  async ({ fileId }) => {
   try {
    const drive = driveClient();
    const meta = await drive.files.get({ fileId, fields: 'id,name,mimeType,webViewLink,size' });
    const mime = String(meta.data.mimeType ?? '');

    // Google-native types: export to a plain format
    const exportMimeType = exportTargetFor(mime);
    if (exportMimeType) {
      const r = await drive.files.export({ fileId, mimeType: exportMimeType }, { responseType: 'text' });
      return { content: [{ type: 'text', text: JSON.stringify({
        id:       meta.data.id,
        name:     meta.data.name,
        mimeType: mime,
        exported: exportMimeType,
        body:     r.data,
      }) }] };
    }

    // Plain text mimes: fetch alt=media
    if (isTextMime(mime)) {
      const r = await drive.files.get({ fileId, alt: 'media' as any }, { responseType: 'text' });
      return { content: [{ type: 'text', text: JSON.stringify({
        id:       meta.data.id,
        name:     meta.data.name,
        mimeType: mime,
        body:     r.data,
      }) }] };
    }

    // Binary — return link instead
    return { content: [{ type: 'text', text: JSON.stringify({
      id:           meta.data.id,
      name:         meta.data.name,
      mimeType:     mime,
      size:         meta.data.size,
      webViewLink:  meta.data.webViewLink,
      note:         'Binary file — content not exported. Use the link to view, or search_files for text alternatives.',
    }) }] };
   } catch (err) { return googleApiErrorToMcpContent(err); }
  },
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function exportTargetFor(mime: string): string | null {
  if (mime === 'application/vnd.google-apps.document')     return 'text/plain';
  if (mime === 'application/vnd.google-apps.spreadsheet')  return 'text/csv';
  if (mime === 'application/vnd.google-apps.presentation') return 'text/plain';
  return null;
}

function isTextMime(mime: string): boolean {
  return mime.startsWith('text/')
      || mime === 'application/json'
      || mime === 'application/xml'
      || mime === 'application/javascript'
      || mime === 'application/x-yaml';
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[mcp-google-drive] ready\n');
}

main().catch((err) => {
  process.stderr.write(`[mcp-google-drive] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
