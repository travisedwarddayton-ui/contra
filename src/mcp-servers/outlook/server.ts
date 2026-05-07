/**
 * mcp-outlook — self-hosted MCP server for Microsoft 365 / Outlook mail.
 *
 * Wraps the Microsoft Graph mail API behind MCP. Stdio transport, spawned
 * per-call by mcporter; receives a fresh access_token via env
 * (`OUTLOOK_ACCESS_TOKEN`). Per-tenant isolation enforced by Contra before
 * spawn — the server has no concept of tenancy and does no token refresh
 * of its own (Contra refreshes via getValidAccessToken before each call).
 *
 * Tools (mirror of mcp-gmail):
 *   search_messages — Microsoft Graph $search/$filter query → matching metadata
 *   get_message     — full body + headers for a specific id
 *   list_folders    — mail folders (replaces Gmail's list_labels)
 *   send_reply      — reply to a specific message, preserving conversationId
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me';

function accessToken(): string {
  const t = process.env.OUTLOOK_ACCESS_TOKEN;
  if (!t) throw new Error('OUTLOOK_ACCESS_TOKEN environment variable is required');
  return t;
}

async function graphGet(path: string): Promise<any> {
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    headers: { Authorization: `Bearer ${accessToken()}`, accept: 'application/json' },
  });
  if (res.status === 401) throw new Error('Microsoft Graph: unauthorized (token expired or revoked)');
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Microsoft Graph ${res.status} on ${path}: ${txt.slice(0, 200)}`);
  }
  return res.json();
}

async function graphPost(path: string, body: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken()}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  // /reply etc. return 202 Accepted with empty body
  let data: any = null;
  if (res.headers.get('content-type')?.includes('application/json')) {
    data = await res.json().catch(() => null);
  }
  if (res.status === 401) throw new Error('Microsoft Graph: unauthorized (token expired or revoked)');
  if (!res.ok) {
    const txt = data ? JSON.stringify(data) : await res.text().catch(() => '');
    throw new Error(`Microsoft Graph ${res.status} on ${path}: ${txt.slice(0, 300)}`);
  }
  return { status: res.status, data };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-outlook',
  version: '0.1.0',
});

// ---- search_messages ------------------------------------------------------

server.registerTool(
  'search_messages',
  {
    title: 'Search Outlook messages',
    description:
      'Search the user\'s Outlook mailbox. Pass a Microsoft Graph $search expression ' +
      '(e.g. "from:notifications@stripe.com" or "API key"). Returns metadata only — ' +
      'use get_message for the full body.',
    inputSchema: {
      query: z.string().describe('Microsoft Graph $search query.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25, max 50).'),
    },
  },
  async ({ query, limit }) => {
    const top = limit ?? 25;
    // $search and $orderby can't be combined in Graph; rely on receivedDateTime default ordering.
    const qs = new URLSearchParams({
      $top:    String(top),
      $search: `"${query.replace(/"/g, '\\"')}"`,
      $select: 'id,conversationId,from,toRecipients,subject,bodyPreview,receivedDateTime,isRead,categories',
    });
    const data = await graphGet(`/messages?${qs.toString()}`);
    const items = Array.isArray(data?.value) ? data.value : [];
    const results = items.map((m: any) => ({
      id:               m.id,
      conversationId:   m.conversationId ?? null,
      from:             formatAddress(m.from?.emailAddress),
      to:               (m.toRecipients ?? []).map((r: any) => formatAddress(r.emailAddress)).join(', '),
      subject:          m.subject ?? '',
      bodyPreview:      m.bodyPreview ?? '',
      receivedDateTime: m.receivedDateTime ?? null,
      isRead:           Boolean(m.isRead),
      categories:       Array.isArray(m.categories) ? m.categories : [],
    }));
    return { content: [{ type: 'text', text: JSON.stringify(results) }] };
  },
);

// ---- get_message ----------------------------------------------------------

server.registerTool(
  'get_message',
  {
    title: 'Get a single Outlook message',
    description: 'Fetch full body + headers for a specific message id.',
    inputSchema: {
      messageId: z.string().describe('Microsoft Graph message id.'),
    },
  },
  async ({ messageId }) => {
    const data = await graphGet(`/messages/${encodeURIComponent(messageId)}`);
    const out = {
      id:               data.id,
      conversationId:   data.conversationId ?? null,
      from:             formatAddress(data.from?.emailAddress),
      to:               (data.toRecipients ?? []).map((r: any) => formatAddress(r.emailAddress)).join(', '),
      cc:               (data.ccRecipients ?? []).map((r: any) => formatAddress(r.emailAddress)).join(', '),
      subject:          data.subject ?? '',
      receivedDateTime: data.receivedDateTime ?? null,
      isRead:           Boolean(data.isRead),
      bodyText:         data.body?.contentType === 'text'
                          ? (data.body?.content ?? '')
                          : stripHtml(data.body?.content ?? ''),
      categories:       Array.isArray(data.categories) ? data.categories : [],
    };
    return { content: [{ type: 'text', text: JSON.stringify(out) }] };
  },
);

// ---- list_folders ---------------------------------------------------------

server.registerTool(
  'list_folders',
  {
    title: 'List Outlook mail folders',
    description: 'Returns all mail folders. Useful for building filter queries (Inbox, Junk, Archive, …).',
    inputSchema: {},
  },
  async () => {
    const data = await graphGet('/mailFolders?$top=100&$select=id,displayName,totalItemCount,unreadItemCount');
    const folders = (data?.value ?? []).map((f: any) => ({
      id:              f.id,
      name:            f.displayName,
      totalItemCount:  f.totalItemCount,
      unreadItemCount: f.unreadItemCount,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(folders) }] };
  },
);

// ---- send_reply -----------------------------------------------------------

server.registerTool(
  'send_reply',
  {
    title: 'Reply to an Outlook message',
    description:
      'Send a plain-text reply to a specific message. Microsoft Graph preserves the ' +
      'conversationId automatically so the reply lands in the same thread.',
    inputSchema: {
      replyTo: z.string().describe('Microsoft Graph message id to reply to.'),
      body:    z.string().min(1).describe('Plain-text body of the reply.'),
    },
  },
  async ({ replyTo, body }) => {
    // POST /me/messages/{id}/reply with body. Graph returns 202 Accepted; the
    // sent message id isn't returned synchronously — we surface conversationId
    // by fetching the original right after for symmetry with mcp-gmail.
    await graphPost(`/messages/${encodeURIComponent(replyTo)}/reply`, {
      message: { body: { contentType: 'text', content: body } },
    });
    const orig = await graphGet(`/messages/${encodeURIComponent(replyTo)}?$select=id,conversationId`);
    return {
      content: [{ type: 'text', text: JSON.stringify({
        // Outlook /reply queues the message; sentMessageId is set asynchronously.
        // We return the original messageId as a best-effort handle and
        // conversationId for thread continuity.
        sentMessageId: orig.id,
        threadId:      orig.conversationId ?? '',
      }) }],
    };
  },
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAddress(ea: { name?: string; address?: string } | undefined): string {
  if (!ea?.address) return '';
  const name = ea.name?.trim();
  return name ? `${name} <${ea.address}>` : ea.address;
}

/** Best-effort HTML→text stripper — enough for body previews without pulling in a heavy parser. */
function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[mcp-outlook] ready\n');
}

main().catch((err) => {
  process.stderr.write(`[mcp-outlook] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
