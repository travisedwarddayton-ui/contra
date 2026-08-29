/**
 * gmail-agent — third integration agent under rev-4.
 *
 * Distinguishing feature: gmail-agent leverages Contra's EXISTING Google
 * OAuth flow (the one tenants use to sign in). It does NOT trigger a
 * separate OAuth dance. Instead:
 *
 *   - On connect: looks up the tenant's Gmail email_accounts (created by
 *     `core/auth.ts` on sign-in / add-inbox flows). If at least one exists,
 *     registers the mcp-gmail stdio server in mcporter.json with a fresh
 *     access_token via env. If none, returns 'oauth-required' pointing at
 *     the existing /auth/google?mode=add-inbox endpoint.
 *
 *   - Before any tool call: refreshes the access_token via the existing
 *     `getValidAccessToken` helper, then rewrites the mcporter.json env so
 *     the next stdio spawn picks up a fresh token. Google access_tokens
 *     are 1-hour TTL; refresh on every invokeRefresh / invokeSearch keeps
 *     the spawned server's window valid.
 *
 * This integration is the load-bearing piece for cross-system credential
 * discovery (Phase 1's planner): once gmail-agent is connected, the planner
 * can plan a Gmail search to find cached creds for providers that email API
 * keys (Twilio, Mailgun, etc.). gmail-agent is also the foundation for
 * google_calendar / google_drive / google_business agents in Phase 3.x —
 * those reuse the same OAuth token with broader scopes.
 *
 * Tools the agent exposes (via mcporter, after connect):
 *   gmail.search_messages — Gmail query string → matching metadata
 *   gmail.get_message     — fetch one message with full body
 *   gmail.list_labels     — labels
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  callToolForTenant,
  listToolsForTenant,
  upsertTenantMcpServer,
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
import { runEmailDAGForThread } from '../email/dag-graph.js';
import { runEmailClusterRefresh } from '../email/cluster-graph.js';
import { runEmailCrossLinkRefresh } from '../email/crosslink-graph.js';
import type { CanonicalEmail, CanonicalAttachment } from '../../core/canonical/email.js';
import { parseAttachment, composeAttachmentsText } from '../../core/email/attachment-parsers/dispatch.js';
import { htmlToText } from '../../core/email/html-to-text.js';
import { embedEmailsBatch } from '../../core/email/embed-email.js';
import * as composio from './composio.js';
import { emailsCol } from '../../core/db/mongo.js';
export type { CanonicalEmail } from '../../core/canonical/email.js';

/** Concurrency cap for fan-out Gmail API calls. Stays well inside the
 *  per-user 250-req-per-100s budget. The MCP server's own metadata
 *  loop uses the same cap; we re-use the number for body + attachment
 *  fetches so the overall refresh tick stays predictable. */
const GMAIL_FETCH_CONCURRENCY = 8;

/**
 * Generic concurrency-capped map. Used for fan-out fetches in
 * fetch_bodies and fetch_attachments. Same shape as the worker pool in
 * the MCP server's search_messages — but kept local to the refresh
 * graph because the failure handling differs (we want partial-success
 * to fall through rather than retry indefinitely).
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      try { out[i] = await worker(items[i], i); }
      catch (err: any) {
        // Surface the error as the result; caller decides what to do.
        out[i] = err as any;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return out;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const GMAIL_AGENT_ID        = makeAgentId('gmail-agent');
export const GMAIL_MCP_SERVER_NAME = 'gmail';

function gmailMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.GMAIL_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.GMAIL_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/gmail/server.js')] };
}

// ---------------------------------------------------------------------------
// Token plumbing — refresh + rewrite mcporter env so next stdio spawn is fresh
// ---------------------------------------------------------------------------

/**
 * Pick the tenant's primary Gmail account. v1: first connected, healthy
 * inbox. Multi-inbox routing comes in Phase 3.x when we add UI for it.
 */
async function pickPrimaryGmailAccountId(tenantId: TenantId): Promise<string | null> {
  const accounts = await listAccountsByTenant(tenantId);
  const gmail = accounts.find(a => a.provider === 'gmail' && a.isConnected && !a.needsReauth);
  return gmail?.accountId ?? null;
}

/**
 * Refresh the access token via existing core machinery, then write it into
 * the tenant's mcporter.json env block so the next stdio spawn picks it up.
 * Idempotent.
 */
async function ensureFreshTokenInMcpConfig(tenantId: TenantId): Promise<{ ok: true; accountId: string } | { ok: false; reason: string }> {
  const accountId = await pickPrimaryGmailAccountId(tenantId);
  if (!accountId) return { ok: false, reason: 'No connected Gmail inbox for tenant — sign in or add-inbox via /auth/google.' };

  let token: string;
  try {
    token = await getValidAccessToken(tenantId, accountId);
  } catch (err: any) {
    return { ok: false, reason: `Gmail token refresh failed: ${err?.message ?? err}` };
  }

  const cmd = gmailMcpStdioCommand();
  const cfg = await readTenantMcporterConfig(tenantId);
  cfg.mcpServers[GMAIL_MCP_SERVER_NAME] = {
    command: cmd.command,
    args:    cmd.args,
    transport: 'stdio',
    env: {
      GMAIL_ACCESS_TOKEN: token,
      // Email DAG α — the Gmail MCP exposes query_open_commitments /
      // query_open_questions / query_action_items / query_owe_list
      // which read the per-tenant FalkorDB graph + Mongo collections
      // written by the EmailDAGGraph. Travis 2026-05-12 directive.
      MONGO_URI: process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra',
      TENANT_ID: tenantId,
    },
  };
  await writeTenantMcporterConfig(tenantId, cfg);
  return { ok: true, accountId };
}

// ===========================================================================
// CONNECT — register Gmail MCP using the tenant's existing OAuth account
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
          authUrl: '/auth/google',
          message: r.reason,
        },
      };
    }
    return {
      result: { status: 'connected' as const, accountId: r.accountId },
    };
  })
  .addNode('verify', async (state) => {
    if (state.result?.status !== 'connected') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, GMAIL_MCP_SERVER_NAME);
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
          message: `Gmail probe failed: ${err?.message ?? err}`,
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
    agentId: GMAIL_AGENT_ID,
    graph:   compiled,
    input:   { tenantId },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}

// ===========================================================================
// SEARCH MESSAGES — callable subgraph for the planner's cross-system discovery
// ===========================================================================
//
// This is the load-bearing tool for Phase 1's agentic-configuration planner:
// when planning to connect e.g. Twilio (which emails API keys), the planner
// can dispatch `cross-system-discovery` with source='gmail' tool='search_messages'
// args={query:'from:twilio.com api key newer_than:90d'}. The result lands in
// the wizard with an explicit approval gate before the credential is used.

const SearchMessagesState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  query:    Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  limit:    Annotation<number>({ default: () => 25, reducer: (_, v) => v }),
  results:  Annotation<Array<{
    id: string;
    threadId: string | null;
    from: string;
    subject: string;
    snippet: string;
    date: string;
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
        GMAIL_MCP_SERVER_NAME,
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
  results: Array<{ id: string; threadId: string | null; from: string; subject: string; snippet: string; date: string }>;
  needsReauth: boolean;
}> {
  const compiled = await compileFor(tenantId, searchGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: GMAIL_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, query, limit },
  });
  const final = result as { results: any[]; needsReauth: boolean };
  return { results: final.results ?? [], needsReauth: final.needsReauth ?? false };
}

// ===========================================================================
// REFRESH — scheduled sync: pull recent messages, canonicalize, persist
// ===========================================================================

const RefreshState = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  windowDays:  Annotation<number>({ default: () => 1, reducer: (_, v) => v }),
  accountId:   Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  // search → metadata for each new message (id, threadId, snippet, etc.)
  searchHits:  Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  // fetch_bodies → full message payloads from get_message. Each is
  // { id, threadId, from, to, cc, bcc, subject, date, snippet,
  //   labelIds, bodyText, bodyHtml, attachments[] }.
  fullMessages: Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  // fetch_and_parse_attachments → per-messageId list of CanonicalAttachment
  attachmentsByMessage: Annotation<Record<string, CanonicalAttachment[]>>({
    default: () => ({}), reducer: (_, v) => v,
  }),
  canonical:   Annotation<CanonicalEmail[]>({ default: () => [], reducer: (_, v) => v }),
  needsReauth: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const refreshGraphBuilder = new StateGraph(RefreshState)
  .addNode('refresh-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) return { needsReauth: true };
    return { accountId: r.accountId };
  })
  // search → metadata-only id discovery. Cheap; the heavy lifting is
  // in fetch_bodies. We still use search_messages because it's
  // concurrency-capped + retry-aware for the metadata leg.
  .addNode('search', async (state) => {
    if (state.needsReauth) return {};
    try {
      const r: any = await callToolForTenant(
        state.tenantId,
        GMAIL_MCP_SERVER_NAME,
        'search_messages',
        { query: `newer_than:${state.windowDays}d`, limit: 50 },
      );
      return { searchHits: extractJsonFromMcpResult(r) };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  // fetch_bodies → call get_message for each id in parallel. This is
  // the structural fix to the 2026-05-15 "agent reading 200-char
  // snippets" bug. We now pull the full payload (text/plain +
  // text/html + attachment metadata) for every message.
  .addNode('fetch_bodies', async (state) => {
    if (state.needsReauth || state.searchHits.length === 0) return {};
    const ids = state.searchHits
      .map((h: any) => String(h?.id ?? ''))
      .filter(Boolean);
    if (ids.length === 0) return {};
    const results = await mapWithConcurrency(ids, GMAIL_FETCH_CONCURRENCY, async (id) => {
      try {
        const r = await callToolForTenant(
          state.tenantId,
          GMAIL_MCP_SERVER_NAME,
          'get_message',
          { messageId: id },
        );
        const parsed = extractFirstJsonObjectFromMcpResult(r);
        return parsed;
      } catch (err: any) {
        console.warn(`[gmail-agent] get_message failed for id=${id}: ${err?.message ?? err}`);
        return null;
      }
    });
    const fullMessages = results.filter((m: any) => m && typeof m === 'object' && m.id);
    console.log(`[gmail-agent] fetched full bodies: ${fullMessages.length}/${ids.length}`);
    return { fullMessages };
  })
  // fetch_and_parse_attachments → for each attachment in each
  // message, fetch the bytes via get_attachment and route through
  // the parser dispatcher (PDF / ICS / text). The result is an
  // array of CanonicalAttachment keyed by messageId; canonicalize
  // pulls them in.
  .addNode('fetch_and_parse_attachments', async (state) => {
    if (state.fullMessages.length === 0) return {};
    type AttRef = { messageId: string; attachmentId: string; filename: string; mimeType: string; sizeBytes: number };
    const queue: AttRef[] = [];
    for (const m of state.fullMessages) {
      const atts = Array.isArray(m?.attachments) ? m.attachments : [];
      for (const a of atts) {
        if (!a?.attachmentId || !a?.filename) continue;
        queue.push({
          messageId:    String(m.id),
          attachmentId: String(a.attachmentId),
          filename:     String(a.filename),
          mimeType:     String(a.mimeType ?? 'application/octet-stream'),
          sizeBytes:    Number(a.sizeBytes ?? 0),
        });
      }
    }
    if (queue.length === 0) return { attachmentsByMessage: {} };

    const parsed = await mapWithConcurrency(queue, GMAIL_FETCH_CONCURRENCY, async (ref) => {
      try {
        const r = await callToolForTenant(
          state.tenantId,
          GMAIL_MCP_SERVER_NAME,
          'get_attachment',
          { messageId: ref.messageId, attachmentId: ref.attachmentId },
        );
        const payload = extractFirstJsonObjectFromMcpResult(r);
        const b64 = String(payload?.base64 ?? '');
        const bytes = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
        const att = await parseAttachment({
          attachmentId: ref.attachmentId,
          filename:     ref.filename,
          mimeType:     ref.mimeType,
          bytes,
        });
        return { messageId: ref.messageId, att };
      } catch (err: any) {
        console.warn(`[gmail-agent] attachment fetch failed (msg=${ref.messageId}, att=${ref.attachmentId}): ${err?.message ?? err}`);
        return {
          messageId: ref.messageId,
          att: {
            attachmentId: ref.attachmentId,
            filename:     ref.filename,
            mimeType:     ref.mimeType,
            sizeBytes:    ref.sizeBytes,
            extractedText: '',
            parseStatus:   'parse_error' as const,
            parseError:    String(err?.message ?? err).slice(0, 500),
          },
        };
      }
    });

    const byMessage: Record<string, CanonicalAttachment[]> = {};
    let totalExtracted = 0;
    for (const r of parsed) {
      if (!r || !(r as any).messageId) continue;
      const { messageId, att } = r as { messageId: string; att: CanonicalAttachment };
      const arr = byMessage[messageId] ?? [];
      arr.push(att);
      byMessage[messageId] = arr;
      if (att.parseStatus === 'extracted') totalExtracted += 1;
    }
    console.log(`[gmail-agent] parsed attachments: ${totalExtracted}/${queue.length} extracted`);
    return { attachmentsByMessage: byMessage };
  })
  // canonicalize → build CanonicalEmail per message using full body
  // + parsed attachments. No more snippet-as-body. The shape now
  // matches what the intent extractor / embedder / cross-link γ
  // expect to see.
  .addNode('canonicalize', async (state) => {
    const canonical = state.fullMessages
      .map((m) => {
        const messageId = String(m?.id ?? '');
        const atts = state.attachmentsByMessage[messageId] ?? [];
        return projectGmailFullMessageToCanonical(m, state.accountId, atts);
      })
      .filter((e): e is CanonicalEmail => e !== null);
    return { canonical };
  })
  // embed → batch voyage-3-lite call. Embeddings land on each
  // CanonicalEmail and get persisted to the :Email FalkorDB node.
  .addNode('embed', async (state) => {
    if (state.canonical.length === 0) return {};
    const vectors = await embedEmailsBatch(state.canonical);
    const withEmbeddings = state.canonical.map((e, i) => ({ ...e, embedding: vectors[i] ?? null }));
    const ok = vectors.filter(v => v !== null).length;
    console.log(`[gmail-agent] embedded: ${ok}/${state.canonical.length} emails`);
    return { canonical: withEmbeddings };
  })
  .addNode('persist', async (state) => {
    if (state.canonical.length === 0) return {};
    const r = await persistCanonicalEmails({ tenantId: state.tenantId, emails: state.canonical });
    console.log(`[gmail-agent] persisted: ${r.emailsWritten} emails, ${r.partiesUpserted} parties, ${r.edgesWritten} FROM edges`);
    return {};
  })
  // Email DAG α — kick the intent extractor for each thread that
  // received new messages in this refresh. Fire-and-forget per thread
  // so a slow Claude call doesn't block the next refresh tick. Each
  // EmailDAGGraph run is idempotent (deriveCommitmentId, etc.), so
  // overlapping invocations land on the same node IDs.
  // Travis 2026-05-12 directive.
  .addNode('extract_intent', async (state) => {
    if (state.canonical.length === 0) return {};
    const threadIds = Array.from(new Set(state.canonical.map(e => e.threadId).filter((t): t is string => !!t)));
    if (threadIds.length === 0) return {};
    const myAddresses = Array.from(new Set(state.canonical.map(e => e.fromAddress?.toLowerCase()).filter((a): a is string => !!a)));
    // Don't block — fire each thread's extraction in parallel, log
    // aggregate outcome. The DAG persist is idempotent and per-thread,
    // so partial failures don't compound.
    Promise.all(threadIds.map(async (threadId) => {
      try {
        const r = await runEmailDAGForThread({ tenantId: state.tenantId, threadId, myAddresses });
        return r;
      } catch (err: any) {
        console.warn(`[email-dag] thread=${threadId} extract failed: ${err?.message ?? err}`);
        return null;
      }
    })).then((rs) => {
      const ok = rs.filter((r): r is NonNullable<typeof r> => !!r && r.outcome === 'extracted');
      const totals = ok.reduce(
        (acc, r) => ({
          commitments: acc.commitments + r.commitmentsWritten,
          questions:   acc.questions   + r.questionsWritten,
          actions:     acc.actions     + r.actionsWritten,
          closures:    acc.closures    + r.closuresApplied,
        }),
        { commitments: 0, questions: 0, actions: 0, closures: 0 },
      );
      console.log(`[email-dag] tenant=${state.tenantId} threads=${threadIds.length} extracted=${ok.length} commitments=${totals.commitments} questions=${totals.questions} actions=${totals.actions} closures=${totals.closures}`);
    }).catch(() => { /* swallow — already per-thread logged */ });
    return {};
  })
  // Email DAG β — cluster pass: topics + projects + relationships.
  // Fire-and-forget; the EmailClusterGraph is idempotent so it's safe
  // to overlap with the next refresh tick. Gated so it only fires when
  // this refresh actually persisted new emails — empty refreshes don't
  // re-cluster (cheap but pointless). Travis 2026-05-12 phase β.
  .addNode('cluster_refresh', async (state) => {
    if (state.canonical.length === 0) return {};
    const myAddresses = Array.from(new Set(state.canonical.map(e => e.fromAddress?.toLowerCase()).filter((a): a is string => !!a)));
    runEmailClusterRefresh({ tenantId: state.tenantId, myAddresses, windowDays: 90 })
      .then((r) => {
        if (r.outcome !== 'clustered') {
          console.warn(`[email-cluster] tenant=${state.tenantId} outcome=${r.outcome} reason=${r.reason ?? ''}`);
          return;
        }
        console.log(`[email-cluster] tenant=${state.tenantId} threads=${r.threadsScanned} topics=${r.topicsWritten} projects=${r.projectsPromoted} relationships=${r.relationshipsWritten} statusFlips=${r.statusFlips}`);
      })
      .catch((err: any) => {
        console.warn(`[email-cluster] tenant=${state.tenantId} failed: ${err?.message ?? err}`);
      });
    return {};
  })
  // Email DAG γ — cross-graph linker: invite-strict + transaction
  // regex + vector fallback. Fire-and-forget; idempotent. Skipped on
  // empty refreshes (nothing to link). Travis 2026-05-12 phase γ.
  .addNode('cross_link', async (state) => {
    if (state.canonical.length === 0) return {};
    runEmailCrossLinkRefresh({ tenantId: state.tenantId, windowDays: 90 })
      .then((r) => {
        if (r.outcome !== 'linked') {
          console.warn(`[email-crosslink] tenant=${state.tenantId} outcome=${r.outcome} reason=${r.reason ?? ''}`);
          return;
        }
        console.log(`[email-crosslink] tenant=${state.tenantId} emails=${r.emailsScanned} eventLinks=${r.eventLinksWritten} (invite=${r.inviteMatches} vector=${r.vectorMatches}) txnLinks=${r.transactionLinksWritten}`);
      })
      .catch((err: any) => {
        console.warn(`[email-crosslink] tenant=${state.tenantId} failed: ${err?.message ?? err}`);
      });
    return {};
  })
  .addEdge(START, 'refresh-token')
  .addConditionalEdges('refresh-token', (s) => (s.needsReauth ? END : 'search'))
  .addConditionalEdges('search', (s) => (s.needsReauth ? END : 'fetch_bodies'))
  .addEdge('fetch_bodies', 'fetch_and_parse_attachments')
  .addEdge('fetch_and_parse_attachments', 'canonicalize')
  .addEdge('canonicalize', 'embed')
  .addEdge('embed', 'persist')
  .addEdge('persist', 'extract_intent')
  .addEdge('extract_intent', 'cluster_refresh')
  .addEdge('cluster_refresh', 'cross_link')
  .addEdge('cross_link', END);

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const compiled = await compileFor(tenantId, refreshGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: GMAIL_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, windowDays: 1 },
  });
  const final = result as { canonical: CanonicalEmail[]; needsReauth: boolean };
  if (final.needsReauth) {
    console.warn(`[gmail-agent] refresh: needs reauth for tenant ${tenantId}`);
  }
  return { count: final.canonical?.length ?? 0, needsReauth: final.needsReauth ?? false };
}

// ===========================================================================
// SEND REPLY — proxy through the MCP server's send_reply tool
// ===========================================================================

/**
 * Send a reply to a Gmail message. Refreshes the access token first via the
 * standard plumbing, then dispatches `gmail.send_reply` through mcporter.
 *
 * Returns the sent message id + thread id, matching the legacy connector's
 * shape so the existing reply endpoint can swap implementations cleanly.
 */
export async function invokeSendReply(
  tenantId: TenantId,
  replyToMessageId: string,
  body: string,
): Promise<{ sentMessageId: string; threadId: string }> {
  // Strip the 'gmail:' namespace if the caller passed a CanonicalEmail.messageId.
  const providerId = replyToMessageId.startsWith('gmail:')
    ? replyToMessageId.slice('gmail:'.length)
    : replyToMessageId;

  // Composio-connected Gmail has no Contra OAuth token — send via Composio.
  if (composio.GMAIL_CONFIGURED()) {
    const col = await emailsCol(String(tenantId));
    const email = await col.findOne({ messageId: { $in: [replyToMessageId, providerId, `gmail:${providerId}`] } });
    if (!email?.threadId || !email?.fromAddress) {
      throw new Error('Cannot send reply: original message not found in store (thread/recipient unknown)');
    }
    const sent = await composio.replyToThread(String(tenantId), {
      thread_id: String(email.threadId),
      recipient_email: String(email.fromAddress),
      message_body: body,
    });
    return { sentMessageId: sent.id, threadId: sent.threadId };
  }

  const r = await ensureFreshTokenInMcpConfig(tenantId);
  if (!r.ok) throw new Error(`Cannot send reply: ${r.reason}`);

  const result: any = await callToolForTenant(
    tenantId,
    GMAIL_MCP_SERVER_NAME,
    'send_reply',
    { replyTo: providerId, body },
  );

  // mcporter wraps results: { content: [{ type: 'text', text: '<JSON>' }] }
  const arr = extractJsonFromMcpResult(result);
  // The send_reply tool returns a single object, not an array — extractor wrapping handles both shapes.
  const parsed = Array.isArray(arr) && arr.length === 0
    ? extractFirstJsonObjectFromMcpResult(result)
    : arr[0];
  if (!parsed?.sentMessageId) throw new Error('send_reply returned no sentMessageId');
  return {
    sentMessageId: String(parsed.sentMessageId),
    threadId:      String(parsed.threadId ?? ''),
  };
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

// ===========================================================================
// DISCONNECT
// ===========================================================================

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, GMAIL_MCP_SERVER_NAME);
  console.log(`[gmail-agent] disconnected for tenant ${tenantId}`);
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

function parseFromHeader(from: string): { name: string; address: string } {
  // "Display Name <addr@host>" or "addr@host"
  const m = from.match(/^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/);
  if (m) return { name: (m[1] ?? '').trim(), address: m[2].toLowerCase() };
  return { name: '', address: from.trim().toLowerCase() };
}

/**
 * Legacy canonicalizer — accepts the metadata-only shape from
 * search_messages. Kept for callers that still want fast metadata
 * projection (e.g. credential-discovery searches). The refresh path
 * now uses projectGmailFullMessageToCanonical instead.
 */
function projectGmailMessageToCanonical(m: any, accountId: string): CanonicalEmail | null {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string') return null;
  const { name, address } = parseFromHeader(String(m.from ?? ''));
  const labelIds: string[] = Array.isArray(m.labelIds) ? m.labelIds.map(String) : [];
  const dateStr = String(m.date ?? '');
  const receivedAt = dateStr ? new Date(dateStr) : new Date();
  return {
    messageId:       `gmail:${m.id}`,
    accountId,
    threadId:        typeof m.threadId === 'string' ? `gmail:${m.threadId}` : null,
    source:          'gmail',
    subject:         String(m.subject ?? ''),
    fromAddress:     address,
    fromName:        name || null,
    toAddresses:     [],
    ccAddresses:     [],
    bccAddresses:    [],
    replyToAddress:  null,
    bodyText:        String(m.snippet ?? ''),
    bodyHtml:        null,
    snippet:         String(m.snippet ?? ''),
    attachments:     [],
    attachmentsText: '',
    embedding:       null,
    receivedAt,
    sentAt:          null,
    isRead:          !labelIds.includes('UNREAD'),
    isStarred:       labelIds.includes('STARRED'),
    isDraft:         labelIds.includes('DRAFT'),
    hasAttachments:  false,
    attachmentCount: 0,
    labels:          labelIds,
    importance:      labelIds.includes('IMPORTANT') ? 'high' : 'normal',
    sizeBytes:       null,
  };
}

/**
 * Refresh-path canonicalizer — accepts the FULL payload from
 * get_message (bodyText + bodyHtml + recipient lists + attachment
 * metadata) and the parsed attachment array. Produces a complete
 * CanonicalEmail.
 *
 * Travis 2026-05-15 — replaces the snippet-as-bodyText behaviour that
 * left ~95% of email content invisible to the intent extractor.
 */
function projectGmailFullMessageToCanonical(
  m: any,
  accountId: string,
  attachments: CanonicalAttachment[],
): CanonicalEmail | null {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string') return null;
  const { name, address } = parseFromHeader(String(m.from ?? ''));
  const labelIds: string[] = Array.isArray(m.labelIds) ? m.labelIds.map(String) : [];
  const dateStr = String(m.date ?? '');
  const receivedAt = dateStr ? new Date(dateStr) : new Date();

  // Body picker — defence-in-depth on the MCP server's own picker.
  //
  // The MCP server returns `m.bodyText` already chosen as the longer
  // of (text/plain, stripHtmlInline(html)). We re-apply the same rule
  // here using the canonical htmlToText helper (more thorough than
  // the MCP server's inline strip — better block-break handling,
  // wider entity table). If the canonical strip produces something
  // longer than what the MCP picked, take that.
  //
  // Travis 2026-05-15 — ASB Barcelona stub-and-html senders. A 22-char
  // text/plain "view in browser" link must NEVER win against a
  // 100KB HTML newsletter body. Length compare beats "if empty"
  // because the stub IS non-empty.
  const mcpBodyText = String(m.bodyText ?? '');
  const bodyHtml    = m.bodyHtml ? String(m.bodyHtml) : null;
  const canonicalHtmlText = bodyHtml ? htmlToText(bodyHtml) : '';
  let bodyText: string;
  if (canonicalHtmlText.length > mcpBodyText.length * 1.2) {
    bodyText = canonicalHtmlText;
  } else if (mcpBodyText.length >= canonicalHtmlText.length) {
    bodyText = mcpBodyText;
  } else {
    bodyText = canonicalHtmlText;
  }

  const attachmentsText = composeAttachmentsText(attachments);

  return {
    messageId:       `gmail:${m.id}`,
    accountId,
    threadId:        typeof m.threadId === 'string' ? `gmail:${m.threadId}` : null,
    source:          'gmail',
    subject:         String(m.subject ?? ''),
    fromAddress:     address,
    fromName:        name || null,
    toAddresses:     parseAddressList(String(m.to ?? '')),
    ccAddresses:     parseAddressList(String(m.cc ?? '')),
    bccAddresses:    parseAddressList(String(m.bcc ?? '')),
    replyToAddress:  parseAddressList(String(m.replyTo ?? ''))[0] ?? null,
    bodyText,
    bodyHtml,
    snippet:         String(m.snippet ?? ''),
    attachments,
    attachmentsText,
    embedding:       null,  // set by the embed node
    receivedAt,
    sentAt:          null,
    isRead:          !labelIds.includes('UNREAD'),
    isStarred:       labelIds.includes('STARRED'),
    isDraft:         labelIds.includes('DRAFT'),
    hasAttachments:  attachments.length > 0,
    attachmentCount: attachments.length,
    labels:          labelIds,
    importance:      labelIds.includes('IMPORTANT') ? 'high' : 'normal',
    sizeBytes:       Number(m.sizeEstimate ?? 0) || null,
  };
}

/** Parse a comma-separated "Name <addr>, addr2" header into addresses only. */
function parseAddressList(raw: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(s => {
      const m = s.match(/<([^>]+)>/);
      return (m ? m[1] : s).trim().toLowerCase();
    })
    .filter(s => s.includes('@'));
}
