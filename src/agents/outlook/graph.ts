/**
 * outlook-agent — fourth integration agent under rev-4.
 *
 * Microsoft 365 / Outlook mail. Mirror of gmail-agent's structure with
 * Microsoft OAuth instead of Google. Like gmail-agent, this one leverages
 * Contra's EXISTING tenant Microsoft OAuth from sign-in (`/auth/microsoft`)
 * — does NOT trigger a separate dance.
 *
 * Subgraphs:
 *   connect              — register mcp-outlook with fresh access_token
 *   refresh              — scheduled sync; pull recent messages via search,
 *                          canonicalize to CanonicalEmail, persist via
 *                          shared persistCanonicalEmails (Mongo + FalkorDB)
 *   search_messages      — callable subgraph (cross-system discovery
 *                          parity with gmail-agent for the planner)
 *   send_reply           — proxy to mcp-outlook's send_reply tool
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  callToolForTenant,
  listToolsForTenant,
  removeTenantMcpServer,
  readTenantMcporterConfig,
  writeTenantMcporterConfig,
} from '../../core/agents/mcp.js';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import { listAccountsByTenant } from '../../core/email-accounts.js';
import { getValidAccessToken } from '../../core/oauth-refresh.js';
import { persistCanonicalEmails } from '../../core/canonical/persist-emails.js';
import type { CanonicalEmail } from '../../core/canonical/email.js';
export type { CanonicalEmail } from '../../core/canonical/email.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OUTLOOK_AGENT_ID        = makeAgentId('outlook-agent');
export const OUTLOOK_MCP_SERVER_NAME = 'outlook';

function outlookMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.OUTLOOK_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.OUTLOOK_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/outlook/server.js')] };
}

// ---------------------------------------------------------------------------
// Token plumbing — refresh + rewrite mcporter env so next stdio spawn is fresh
// ---------------------------------------------------------------------------

async function pickPrimaryOutlookAccountId(tenantId: TenantId): Promise<string | null> {
  const accounts = await listAccountsByTenant(tenantId);
  const outlook = accounts.find(a => a.provider === 'outlook' && a.isConnected && !a.needsReauth);
  return outlook?.accountId ?? null;
}

async function ensureFreshTokenInMcpConfig(tenantId: TenantId): Promise<{ ok: true; accountId: string } | { ok: false; reason: string }> {
  const accountId = await pickPrimaryOutlookAccountId(tenantId);
  if (!accountId) return { ok: false, reason: 'No connected Outlook inbox for tenant — sign in with Microsoft via /auth/microsoft.' };

  let token: string;
  try {
    token = await getValidAccessToken(tenantId, accountId);
  } catch (err: any) {
    return { ok: false, reason: `Outlook token refresh failed: ${err?.message ?? err}` };
  }

  const cmd = outlookMcpStdioCommand();
  const cfg = await readTenantMcporterConfig(tenantId);
  cfg.mcpServers[OUTLOOK_MCP_SERVER_NAME] = {
    command: cmd.command,
    args:    cmd.args,
    transport: 'stdio',
    env: {
      OUTLOOK_ACCESS_TOKEN: token,
    },
  };
  await writeTenantMcporterConfig(tenantId, cfg);
  return { ok: true, accountId };
}

// ===========================================================================
// CONNECT
// ===========================================================================

const ConnectState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  result:   Annotation<{
    status:    'connected' | 'oauth-required' | 'error';
    tools?:    Array<{ name: string; description?: string }>;
    authUrl?:  string;
    accountId?: string;
    message?:  string;
  } | null>({ default: () => null, reducer: (_, v) => v }),
});

const connectGraphBuilder = new StateGraph(ConnectState)
  .addNode('ensure-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) {
      return {
        result: {
          status:  'oauth-required' as const,
          authUrl: '/auth/microsoft',
          message: r.reason,
        },
      };
    }
    return { result: { status: 'connected' as const, accountId: r.accountId } };
  })
  .addNode('verify', async (state) => {
    if (state.result?.status !== 'connected') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, OUTLOOK_MCP_SERVER_NAME);
      return {
        result: {
          ...state.result,
          tools: tools.map(t => ({ name: t.name, description: t.description })),
        },
      };
    } catch (err: any) {
      return {
        result: {
          status:  'error' as const,
          message: `Outlook probe failed: ${err?.message ?? err}`,
        },
      };
    }
  })
  .addEdge(START, 'ensure-token')
  .addEdge('ensure-token', 'verify')
  .addEdge('verify', END);

export async function invokeConnect(tenantId: TenantId): Promise<{
  status:    'connected' | 'oauth-required' | 'error';
  tools?:    Array<{ name: string; description?: string }>;
  authUrl?:  string;
  accountId?: string;
  message?:  string;
}> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: OUTLOOK_AGENT_ID,
    graph:   compiled,
    input:   { tenantId },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}

// ===========================================================================
// SEARCH MESSAGES — callable subgraph (planner cross-system discovery parity)
// ===========================================================================

const SearchMessagesState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  query:    Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  limit:    Annotation<number>({ default: () => 25, reducer: (_, v) => v }),
  results:  Annotation<Array<{
    id: string;
    conversationId: string | null;
    from: string;
    subject: string;
    bodyPreview: string;
    receivedDateTime: string | null;
    isRead: boolean;
  }>>({ default: () => [], reducer: (_, v) => v }),
  needsReauth: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const searchGraphBuilder = new StateGraph(SearchMessagesState)
  .addNode('refresh-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) return { needsReauth: true };
    return {};
  })
  .addNode('search', async (state) => {
    if (state.needsReauth) return {};
    try {
      const r: any = await callToolForTenant(
        state.tenantId,
        OUTLOOK_MCP_SERVER_NAME,
        'search_messages',
        { query: state.query, limit: state.limit },
      );
      return { results: extractJsonFromMcpResult(r) };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  .addEdge(START, 'refresh-token')
  .addConditionalEdges('refresh-token', (s) => (s.needsReauth ? END : 'search'))
  .addEdge('search', END);

export async function invokeSearchMessages(
  tenantId: TenantId,
  query: string,
  limit: number = 25,
): Promise<{
  results: Array<{ id: string; conversationId: string | null; from: string; subject: string; bodyPreview: string; receivedDateTime: string | null; isRead: boolean }>;
  needsReauth: boolean;
}> {
  const compiled = await compileFor(tenantId, searchGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: OUTLOOK_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, query, limit },
  });
  const final = result as { results: any[]; needsReauth: boolean };
  return { results: final.results ?? [], needsReauth: final.needsReauth ?? false };
}

// ===========================================================================
// REFRESH — scheduled sync
// ===========================================================================
//
// Microsoft Graph $search doesn't accept a date-window argument, so we use
// $filter on receivedDateTime via the search_messages tool's query string.
// (The tool layer accepts the raw $search query — we pass a date-bracketed
// expression that Graph parses correctly.)

const RefreshState = Annotation.Root({
  tenantId:     Annotation<TenantId>,
  windowDays:   Annotation<number>({ default: () => 1, reducer: (_, v) => v }),
  accountId:    Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  rawMessages:  Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  canonical:    Annotation<CanonicalEmail[]>({ default: () => [], reducer: (_, v) => v }),
  needsReauth:  Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const refreshGraphBuilder = new StateGraph(RefreshState)
  .addNode('refresh-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) return { needsReauth: true };
    return { accountId: r.accountId };
  })
  .addNode('search', async (state) => {
    if (state.needsReauth) return {};
    try {
      // Graph $search returns the most-recent messages by default; for a
      // refresh we just pull the recent batch (50 messages) and let the
      // upsert + receivedDateTime filtering happen at the persist layer.
      // Graph search doesn't natively accept a date predicate inside $search,
      // so we fetch a bigger window and filter client-side.
      const r: any = await callToolForTenant(
        state.tenantId,
        OUTLOOK_MCP_SERVER_NAME,
        'search_messages',
        { query: 'received', limit: 50 },
      );
      const all = extractJsonFromMcpResult(r);
      const cutoff = Date.now() - state.windowDays * 86400_000;
      const recent = all.filter((m: any) => {
        const ts = m.receivedDateTime ? Date.parse(m.receivedDateTime) : 0;
        return ts >= cutoff;
      });
      return { rawMessages: recent };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  .addNode('canonicalize', async (state) => {
    const canonical = state.rawMessages
      .map((m) => projectOutlookMessageToCanonical(m, state.accountId))
      .filter((e): e is CanonicalEmail => e !== null);
    return { canonical };
  })
  .addNode('persist', async (state) => {
    if (state.canonical.length === 0) return {};
    const r = await persistCanonicalEmails({ tenantId: state.tenantId, emails: state.canonical });
    console.log(`[outlook-agent] persisted: ${r.emailsWritten} emails, ${r.partiesUpserted} parties, ${r.edgesWritten} FROM edges`);
    return {};
  })
  .addEdge(START, 'refresh-token')
  .addConditionalEdges('refresh-token', (s) => (s.needsReauth ? END : 'search'))
  .addConditionalEdges('search', (s) => (s.needsReauth ? END : 'canonicalize'))
  .addEdge('canonicalize', 'persist')
  .addEdge('persist', END);

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const compiled = await compileFor(tenantId, refreshGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: OUTLOOK_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, windowDays: 1 },
  });
  const final = result as { canonical: CanonicalEmail[]; needsReauth: boolean };
  if (final.needsReauth) {
    console.warn(`[outlook-agent] refresh: needs reauth for tenant ${tenantId}`);
  }
  return { count: final.canonical?.length ?? 0, needsReauth: final.needsReauth ?? false };
}

// ===========================================================================
// SEND REPLY
// ===========================================================================

export async function invokeSendReply(
  tenantId: TenantId,
  replyToMessageId: string,
  body: string,
): Promise<{ sentMessageId: string; threadId: string }> {
  const r = await ensureFreshTokenInMcpConfig(tenantId);
  if (!r.ok) throw new Error(`Cannot send reply: ${r.reason}`);

  // Strip the 'outlook:' namespace if the caller passed a CanonicalEmail.messageId.
  const providerId = replyToMessageId.startsWith('outlook:')
    ? replyToMessageId.slice('outlook:'.length)
    : replyToMessageId;

  const result: any = await callToolForTenant(
    tenantId,
    OUTLOOK_MCP_SERVER_NAME,
    'send_reply',
    { replyTo: providerId, body },
  );
  const parsed = extractFirstJsonObjectFromMcpResult(result);
  if (!parsed?.sentMessageId) throw new Error('send_reply returned no sentMessageId');
  return {
    sentMessageId: String(parsed.sentMessageId),
    threadId:      String(parsed.threadId ?? ''),
  };
}

// ===========================================================================
// DISCONNECT
// ===========================================================================

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, OUTLOOK_MCP_SERVER_NAME);
  console.log(`[outlook-agent] disconnected for tenant ${tenantId}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractJsonFromMcpResult(result: any): any[] {
  if (!result) return [];
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text);
          if (Array.isArray(parsed)) return parsed;
        } catch {/* ignore */}
      }
    }
  }
  if (Array.isArray(result)) return result;
  return [];
}

function extractFirstJsonObjectFromMcpResult(result: any): any {
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try { return JSON.parse(part.text); } catch {/* ignore */}
      }
    }
  }
  return null;
}

function parseFormattedAddress(formatted: string): { name: string | null; address: string } {
  // "Display <addr@host>" or "addr@host" or empty
  const m = formatted.match(/^\s*(?:([^<]*?)\s*)?<([^>]+)>\s*$/);
  if (m) return { name: m[1]?.trim() || null, address: m[2].toLowerCase() };
  return { name: null, address: formatted.trim().toLowerCase() };
}

function projectOutlookMessageToCanonical(m: any, accountId: string): CanonicalEmail | null {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string') return null;
  const fromParsed = parseFormattedAddress(String(m.from ?? ''));
  const toAddresses = String(m.to ?? '')
    .split(',')
    .map(s => parseFormattedAddress(s.trim()).address)
    .filter(Boolean);

  const dateStr = String(m.receivedDateTime ?? '');
  const receivedAt = dateStr ? new Date(dateStr) : new Date();

  return {
    messageId:       `outlook:${m.id}`,
    accountId,
    threadId:        typeof m.conversationId === 'string' ? `outlook:${m.conversationId}` : null,
    source:          'outlook',
    subject:         String(m.subject ?? ''),
    fromAddress:     fromParsed.address,
    fromName:        fromParsed.name,
    toAddresses,
    ccAddresses:     [],
    bccAddresses:    [],
    replyToAddress:  null,
    bodyText:        String(m.bodyPreview ?? ''),
    bodyHtml:        null,
    snippet:         String(m.bodyPreview ?? ''),
    // Outlook ingest hasn't been upgraded to the engineered pipeline
    // yet (2026-05-15) — keep these as defaults so the shape stays
    // CanonicalEmail-compatible. When Outlook gets the same treatment,
    // populate from Graph API attachments + full body.
    attachments:     [],
    attachmentsText: '',
    embedding:       null,
    receivedAt,
    sentAt:          null,
    isRead:          Boolean(m.isRead),
    isStarred:       Array.isArray(m.categories) && m.categories.includes('Starred'),
    isDraft:         false,                 // search result doesn't include isDraft; full fetch would
    hasAttachments:  false,                 // ditto
    attachmentCount: 0,
    labels:          Array.isArray(m.categories) ? m.categories : [],
    importance:      'normal',
    sizeBytes:       null,
  };
}
