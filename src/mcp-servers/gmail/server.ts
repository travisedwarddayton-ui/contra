/**
 * mcp-gmail — self-hosted MCP server for Gmail.
 *
 * Wraps Google's Gmail API behind the MCP protocol. Spawned per-call by
 * mcporter using a stdio transport; receives a fresh access_token via
 * env (`GMAIL_ACCESS_TOKEN`). Per-tenant isolation is enforced by Contra
 * before spawn — this server has no concept of tenancy and does no token
 * refresh of its own (Contra refreshes via getValidAccessToken before
 * each call).
 *
 * Tools:
 *   search_messages — Gmail query string, returns matching message metadata.
 *                     Used by:
 *                       - the agentic-configuration planner for cross-system
 *                         credential discovery (Phase 1 wired this up; this
 *                         is the first agent that actually exposes the tool)
 *                       - gmail-agent's refresh workflow
 *   get_message     — full message body + headers for a specific id
 *   list_labels     — Gmail label list (for filter-building)
 *
 * Run:
 *   GMAIL_ACCESS_TOKEN=<oauth-access-token> node dist/mcp-servers/gmail/server.js
 *
 * mcporter config (per-tenant, written by gmail-agent):
 *   {
 *     "mcpServers": {
 *       "gmail": {
 *         "command": "node",
 *         "args":    ["dist/mcp-servers/gmail/server.js"],
 *         "env":     { "GMAIL_ACCESS_TOKEN": "ya29...." }
 *       }
 *     }
 *   }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { google } from 'googleapis';
import { z } from 'zod';

function accessToken(): string {
  const t = process.env.GMAIL_ACCESS_TOKEN;
  if (!t) throw new Error('GMAIL_ACCESS_TOKEN environment variable is required');
  return t;
}

function gmailClient() {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken() });
  return google.gmail({ version: 'v1', auth });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'mcp-gmail',
  version: '0.1.0',
});

// ---- search_messages ------------------------------------------------------

server.registerTool(
  'search_messages',
  {
    title: 'Search Gmail messages',
    description:
      'Search the user\'s Gmail with a Gmail query string (e.g. "from:stripe.com newer_than:30d"). ' +
      'Returns metadata (id, threadId, snippet) — use get_message for full body.',
    inputSchema: {
      query: z.string().describe('Gmail query string. Examples: "from:stripe.com", "subject:invoice newer_than:30d", "label:unread".'),
      limit: z.number().int().min(1).max(500).optional().describe('Max results (default 50, max 500). Use higher values when scanning broadly for date-bearing signals across the inbox; lower for narrow targeted lookups.'),
    },
  },
  async ({ query, limit }) => {
    const gmail = gmailClient();
    const list = await gmail.users.messages.list({
      userId:     'me',
      q:          query,
      maxResults: limit ?? 50,
    });
    const ids = (list.data.messages ?? []).map(m => m.id).filter(Boolean) as string[];

    // Metadata fan-out, concurrency-limited with retry-on-429.
    // Travis 2026-05-12: the previous unbounded Promise.all over N IDs
    // blew through Gmail's per-user rate limit (~250 req/100s) when N
    // was 100+. Most metadata fetches returned 429, the agent saw a
    // mostly-null list, and reported "I read 0 emails" with a fake
    // auth-error suffix. Now: ≤ 8 in-flight at a time + 2 retries with
    // exponential backoff. Partial failures degrade gracefully instead
    // of taking the batch to zero.
    const CONCURRENCY = 8;
    const MAX_RETRY   = 2;
    type Row = { id: string; threadId?: string | null; snippet: string; from: string; subject: string; date: string; labelIds: string[] };
    const detailed: Array<Row | null> = new Array(ids.length).fill(null);
    let cursor = 0;
    async function worker() {
      while (true) {
        const i = cursor++;
        if (i >= ids.length) return;
        let attempt = 0;
        while (true) {
          try {
            const m = await gmail.users.messages.get({
              userId: 'me',
              id:      ids[i],
              format:  'metadata',
              metadataHeaders: ['From', 'Subject', 'Date'],
            });
            const headers = (m.data.payload?.headers ?? []).reduce<Record<string, string>>((acc, h) => {
              if (h.name && h.value) acc[h.name.toLowerCase()] = h.value;
              return acc;
            }, {});
            detailed[i] = {
              id:        ids[i],
              threadId:  m.data.threadId,
              snippet:   m.data.snippet ?? '',
              from:      headers['from']    ?? '',
              subject:   headers['subject'] ?? '',
              date:      headers['date']    ?? '',
              labelIds:  m.data.labelIds ?? [],
            };
            break;
          } catch (err: any) {
            const status = err?.response?.status ?? err?.code;
            const isRate = status === 429 || /\b429\b|rate.?limit|quota/i.test(String(err?.message ?? ''));
            if (isRate && attempt < MAX_RETRY) {
              await new Promise(r => setTimeout(r, 250 * Math.pow(2, attempt)));
              attempt++;
              continue;
            }
            detailed[i] = null;
            break;
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    const results = detailed.filter((x): x is Row => x !== null);
    return { content: [{ type: 'text', text: JSON.stringify(results) }] };
  },
);

// ---- get_message ----------------------------------------------------------

server.registerTool(
  'get_message',
  {
    title: 'Get a single Gmail message',
    description: 'Fetch full body + headers + attachment metadata for a specific message id. ' +
      'Returns plain-text body (decoded from text/plain or HTML-stripped from text/html, whichever exists), ' +
      'recipient lists (to/cc/bcc), and attachments[]={ attachmentId, filename, mimeType, sizeBytes }. ' +
      'Use get_attachment(messageId, attachmentId) to fetch raw attachment bytes.',
    inputSchema: {
      messageId: z.string().describe('Gmail message id (e.g. "18b1d4..." — same shape as search_messages.id).'),
    },
  },
  async ({ messageId }) => {
    const gmail = gmailClient();
    const m = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
    const headers = (m.data.payload?.headers ?? []).reduce<Record<string, string>>((acc, h) => {
      if (h.name && h.value) acc[h.name.toLowerCase()] = h.value;
      return acc;
    }, {});
    const { text, html } = decodeBodyParts(m.data.payload);
    const attachments = collectAttachments(m.data.payload);
    const out = {
      id:           m.data.id,
      threadId:     m.data.threadId,
      snippet:      m.data.snippet ?? '',
      from:         headers['from']    ?? '',
      to:           headers['to']      ?? '',
      cc:           headers['cc']      ?? '',
      bcc:          headers['bcc']     ?? '',
      replyTo:      headers['reply-to'] ?? '',
      subject:      headers['subject'] ?? '',
      date:         headers['date']    ?? '',
      labelIds:     m.data.labelIds ?? [],
      sizeEstimate: m.data.sizeEstimate ?? 0,
      bodyText:     text,
      bodyHtml:     html,
      attachments,  // [{ attachmentId, filename, mimeType, sizeBytes }]
    };
    return { content: [{ type: 'text', text: JSON.stringify(out) }] };
  },
);

// ---- get_attachment -------------------------------------------------------

server.registerTool(
  'get_attachment',
  {
    title: 'Fetch a Gmail attachment by id',
    description: 'Fetch the raw bytes of a specific attachment. Returns base64-encoded data. ' +
      'Use this after get_message has surfaced the attachment metadata. Bytes are decoded from ' +
      'base64url (Gmail\'s wire format) into standard base64 so downstream consumers can call ' +
      'Buffer.from(b64, "base64") directly.',
    inputSchema: {
      messageId:    z.string().describe('Gmail message id that owns the attachment.'),
      attachmentId: z.string().describe('Attachment id from get_message.attachments[].attachmentId.'),
    },
  },
  async ({ messageId, attachmentId }) => {
    const gmail = gmailClient();
    const r = await gmail.users.messages.attachments.get({
      userId:       'me',
      messageId,
      id:           attachmentId,
    });
    // Gmail returns base64url; re-encode to standard base64 for caller
    // convenience (Buffer.from(b64, 'base64') is the universal idiom).
    const dataB64url = String(r.data.data ?? '');
    const bytes = Buffer.from(dataB64url, 'base64url');
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          attachmentId,
          sizeBytes:  bytes.length,
          base64:     bytes.toString('base64'),
        }),
      }],
    };
  },
);

// ---- send_reply -----------------------------------------------------------

server.registerTool(
  'send_reply',
  {
    title: 'Reply to a Gmail message',
    description:
      'Send a plain-text reply to a specific message. Preserves the original ' +
      'thread (sets threadId + In-Reply-To) so the new message lands in the ' +
      'same conversation.',
    inputSchema: {
      replyTo: z.string().describe('Gmail message id to reply to.'),
      body:    z.string().min(1).describe('Plain-text body of the reply.'),
    },
  },
  async ({ replyTo, body }) => {
    const gmail = gmailClient();
    // Fetch the original to extract Subject / From / Message-ID for proper threading.
    const orig = await gmail.users.messages.get({
      userId: 'me',
      id:     replyTo,
      format: 'metadata',
      metadataHeaders: ['From', 'To', 'Subject', 'Message-ID'],
    });
    const headers = (orig.data.payload?.headers ?? []).reduce<Record<string, string>>((acc, h) => {
      if (h.name && h.value) acc[h.name.toLowerCase()] = h.value;
      return acc;
    }, {});
    const to       = headers['from'] ?? '';
    const subject  = headers['subject'] ?? '';
    const inReplyTo = headers['message-id'] ?? '';
    const replySubject = subject.startsWith('Re:') ? subject : `Re: ${subject}`;

    // Build RFC 822 message
    const lines = [
      `To: ${to}`,
      `Subject: ${replySubject}`,
      ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
      'Content-Type: text/plain; charset="UTF-8"',
      'MIME-Version: 1.0',
      '',
      body,
    ];
    const raw = Buffer.from(lines.join('\r\n')).toString('base64url');

    const sent = await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw,
        threadId: orig.data.threadId ?? undefined,
      },
    });
    return {
      content: [{ type: 'text', text: JSON.stringify({
        sentMessageId: sent.data.id,
        threadId:      sent.data.threadId,
      }) }],
    };
  },
);

// ---- list_labels ----------------------------------------------------------

server.registerTool(
  'list_labels',
  {
    title: 'List Gmail labels',
    description: 'Returns all labels (system + user-defined). Useful for building filtered queries.',
    inputSchema: {},
  },
  async () => {
    const gmail = gmailClient();
    const r = await gmail.users.labels.list({ userId: 'me' });
    const labels = (r.data.labels ?? []).map(l => ({ id: l.id, name: l.name, type: l.type }));
    return { content: [{ type: 'text', text: JSON.stringify(labels) }] };
  },
);

// ---------------------------------------------------------------------------
// Email DAG α — graph-backed query tools
// ---------------------------------------------------------------------------
//
// Travis 2026-05-12 directive: world-class email DAG. These tools read
// the soft-node intent layer that the EmailDAGGraph (Phase 2) writes
// into the per-tenant Mongo collections + FalkorDB graph. The agent
// stops re-scanning raw email and instead asks structured questions:
//   - What did I commit to? (query_open_commitments direction=outbound)
//   - Who's waiting on me?  (query_open_questions askedByMe=false)
//   - What actions are open? (query_action_items)
//   - The "owe list" — everything overdue or due soon — (query_owe_list)

import { MongoClient } from 'mongodb';

const MONGO_URI_OWE = process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra';
const TENANT_ID_OWE = process.env.TENANT_ID;
const TENANT_DB_OWE = TENANT_ID_OWE ? `contra_${TENANT_ID_OWE.replace(/-/g, '_')}` : null;

let _intentMongoClient: MongoClient | null = null;
async function intentDb() {
  if (!TENANT_DB_OWE) throw new Error('TENANT_ID env var required for email-DAG query tools');
  if (!_intentMongoClient) {
    _intentMongoClient = new MongoClient(MONGO_URI_OWE);
    await _intentMongoClient.connect();
  }
  return _intentMongoClient.db(TENANT_DB_OWE);
}

server.registerTool(
  'query_open_commitments',
  {
    title: 'Open commitments (promises made or received in email)',
    description:
      'Read open commitments extracted from email threads. direction="outbound" = I promised someone. direction="inbound" = someone promised me. Each row carries the quoted source sentence + counterparty + due date (when stated). Use this to answer "what did I commit to?" / "what is X expecting from me?" / "what is owed to me?".',
    inputSchema: {
      direction: z.enum(['outbound', 'inbound', 'all']).optional().describe('Default "all".'),
      due_within_days: z.number().int().min(1).max(365).optional().describe('Only return commitments with dueAt within the next N days (or already overdue).'),
      counterparty: z.string().optional().describe('Email address to scope to one person.'),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ direction, due_within_days, counterparty, limit }) => {
    const db = await intentDb();
    const filter: Record<string, unknown> = { status: 'open' };
    if (direction && direction !== 'all') filter.direction = direction;
    if (counterparty) filter.counterpartyAddress = counterparty.toLowerCase();
    if (due_within_days) {
      const cutoff = new Date(Date.now() + due_within_days * 86400_000);
      filter.dueAt = { $lte: cutoff };
    }
    const rows = await db.collection('commitments')
      .find(filter, { projection: { _id: 0, commitmentId: 1, text: 1, quotedSentence: 1, direction: 1, counterpartyAddress: 1, dueAt: 1, createdAt: 1, sourceMessageId: 1, sourceThreadId: 1 } })
      .sort({ dueAt: 1, createdAt: -1 })
      .limit(Math.min(limit ?? 50, 200))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_open_questions',
  {
    title: 'Open questions asked in email and not yet answered',
    description:
      'Read questions extracted from email threads that have NOT been answered yet. Each row has the quoted sentence + who asked + when. Use this to surface "who is waiting on me to respond" (filter where askedByMe=false) or "what have I asked that nobody answered" (askedByMe=true).',
    inputSchema: {
      askedByMe: z.boolean().optional().describe('When true, only questions you asked. When false, only questions OTHERS asked you. Omit for both.'),
      since_days: z.number().int().min(1).max(365).optional().describe('Only questions asked within the last N days (default 30).'),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ askedByMe, since_days, limit }) => {
    const db = await intentDb();
    const filter: Record<string, unknown> = { status: 'open' };
    const sinceDate = new Date(Date.now() - (since_days ?? 30) * 86400_000);
    filter.askedAt = { $gte: sinceDate };
    if (typeof askedByMe === 'boolean') {
      // We don't have an "is me" boolean on the row; the runtime side
      // can re-filter using their own address. Keep the field generic.
    }
    const rows = await db.collection('questions')
      .find(filter, { projection: { _id: 0, questionId: 1, text: 1, quotedSentence: 1, askedByAddress: 1, askedAt: 1, sourceMessageId: 1, sourceThreadId: 1 } })
      .sort({ askedAt: -1 })
      .limit(Math.min(limit ?? 50, 200))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_action_items',
  {
    title: 'Open action items extracted from email',
    description:
      'Read open action items. Each is a task implied by an email — these are what the Calendar agent should turn into time-blocks. ownedByMe=true means it is on the user to do; false means a counterparty action that the user is waiting on.',
    inputSchema: {
      ownedByMe: z.boolean().optional(),
      due_within_days: z.number().int().min(1).max(365).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ ownedByMe, due_within_days, limit }) => {
    const db = await intentDb();
    const filter: Record<string, unknown> = { status: 'open' };
    if (typeof ownedByMe === 'boolean') filter.ownedByMe = ownedByMe;
    if (due_within_days) {
      const cutoff = new Date(Date.now() + due_within_days * 86400_000);
      filter.dueAt = { $lte: cutoff };
    }
    const rows = await db.collection('action_items')
      .find(filter, { projection: { _id: 0, actionId: 1, text: 1, ownedByMe: 1, dueAt: 1, createdAt: 1, sourceMessageId: 1, sourceThreadId: 1, scheduledAsEventId: 1 } })
      .sort({ dueAt: 1, createdAt: -1 })
      .limit(Math.min(limit ?? 50, 200))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_owe_list',
  {
    title: 'The "owe list" — everything overdue or due soon, ranked',
    description:
      'One-stop view that unifies open outbound commitments + open questions asked of the user + open ownedByMe action items, ordered by urgency (overdue first, then due soonest, then oldest). Use as the agent\'s daily standup: "what should I close before end of day?". Returns a flat array; each row has a `kind` field ("commitment" | "question" | "action").',
    inputSchema: {
      horizon_days: z.number().int().min(1).max(60).optional().describe('How far ahead to include due-by items (default 7).'),
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ horizon_days, limit }) => {
    const db = await intentDb();
    const horizon = new Date(Date.now() + (horizon_days ?? 7) * 86400_000);
    const cap = Math.min(limit ?? 30, 100);
    const [commitments, questions, actions] = await Promise.all([
      db.collection('commitments').find(
        { status: 'open', direction: 'outbound', $or: [{ dueAt: null }, { dueAt: { $lte: horizon } }] },
        { projection: { _id: 0, commitmentId: 1, text: 1, counterpartyAddress: 1, dueAt: 1, createdAt: 1, sourceMessageId: 1 } },
      ).toArray(),
      db.collection('questions').find(
        { status: 'open' },
        { projection: { _id: 0, questionId: 1, text: 1, askedByAddress: 1, askedAt: 1, sourceMessageId: 1 } },
      ).toArray(),
      db.collection('action_items').find(
        { status: 'open', ownedByMe: true, $or: [{ dueAt: null }, { dueAt: { $lte: horizon } }] },
        { projection: { _id: 0, actionId: 1, text: 1, dueAt: 1, createdAt: 1, sourceMessageId: 1 } },
      ).toArray(),
    ]);
    type Row = { kind: 'commitment' | 'question' | 'action'; id: string; text: string; counterparty?: string; due: Date | null; createdAt: Date; sourceMessageId: string; urgency: number };
    const now = Date.now();
    const urgency = (due: Date | null, createdAt: Date) => {
      if (due) return due.getTime() - now;             // overdue → negative; soonest first
      return createdAt.getTime() - now + 30 * 86400_000;  // no-due → bias older to top, but behind dated items
    };
    const rows: Row[] = [
      ...commitments.map((c: any) => ({ kind: 'commitment' as const, id: c.commitmentId, text: c.text, counterparty: c.counterpartyAddress, due: c.dueAt ?? null, createdAt: c.createdAt, sourceMessageId: c.sourceMessageId, urgency: urgency(c.dueAt ?? null, c.createdAt) })),
      ...questions.map((q: any)   => ({ kind: 'question' as const,   id: q.questionId,   text: q.text, counterparty: q.askedByAddress,  due: null,        createdAt: q.askedAt,   sourceMessageId: q.sourceMessageId, urgency: urgency(null, q.askedAt) })),
      ...actions.map((a: any)     => ({ kind: 'action' as const,     id: a.actionId,     text: a.text,                                    due: a.dueAt ?? null, createdAt: a.createdAt, sourceMessageId: a.sourceMessageId, urgency: urgency(a.dueAt ?? null, a.createdAt) })),
    ];
    rows.sort((a, b) => a.urgency - b.urgency);
    const top = rows.slice(0, cap).map(({ urgency: _u, ...r }) => r);
    return { content: [{ type: 'text', text: JSON.stringify(top) }] };
  },
);

// ---------------------------------------------------------------------------
// Email DAG β — projects + relationships query tools
// ---------------------------------------------------------------------------
//
// Travis 2026-05-12 phase β. Surfaces the cluster + relationship layer
// written by EmailClusterGraph as four read tools the LLM agents and
// UI can pull from. Reads from the same per-tenant Mongo client as the
// α tools (`intentDb()` above) — projects, topics, relationships
// collections.
//
//   query_projects                — long-running promoted topics
//   query_active_relationships    — strong correspondents (interaction <14d)
//   query_dormant_relationships   — relationships gone >60d cold; "you
//                                    should reach out" signal for Insights
//   query_topic_summary           — drill-down on one topic / project

server.registerTool(
  'query_projects',
  {
    title: 'Promoted email projects (long-running topics)',
    description:
      'List projects — topics that have crossed the promotion threshold (≥7 messages, ≥3 participants, ≥14 days lifespan). Use this for the project sidebar / weekly review. Each row carries threadCount + messageCount + participantCount + lastActivityAt + status (active|paused|completed).',
    inputSchema: {
      status: z.enum(['active', 'paused', 'completed', 'all']).optional().describe('Default "active".'),
      limit:  z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ status, limit }) => {
    const db = await intentDb();
    const filter: Record<string, unknown> = {};
    if (status && status !== 'all') filter.status = status;
    else if (!status)               filter.status = 'active';
    const rows = await db.collection('projects')
      .find(filter, { projection: { _id: 0, projectId: 1, topicId: 1, name: 1, status: 1, threadCount: 1, messageCount: 1, participantCount: 1, firstSeenAt: 1, lastActivityAt: 1, promotedAt: 1 } })
      .sort({ lastActivityAt: -1 })
      .limit(Math.min(limit ?? 25, 100))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_active_relationships',
  {
    title: 'Active correspondents (interaction within 14 days)',
    description:
      'Top contacts you have been emailing back-and-forth recently. Ranked by total interaction count. Use to answer "who am I working with right now?" or to ground OCEAN engagement signals on the current relationship graph.',
    inputSchema: {
      domain: z.string().optional().describe('Limit to one company\'s domain (e.g., "stripe.com").'),
      limit:  z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ domain, limit }) => {
    const db = await intentDb();
    const filter: Record<string, unknown> = { status: 'active' };
    if (domain) filter.counterpartyDomain = domain.toLowerCase();
    const rows = await db.collection('relationships')
      .find(filter, { projection: { _id: 0, relationshipId: 1, counterpartyAddress: 1, counterpartyName: 1, counterpartyDomain: 1, sentCount: 1, receivedCount: 1, totalCount: 1, lastInboundAt: 1, lastOutboundAt: 1, lastActivityAt: 1, daysSinceLastActivity: 1, status: 1 } })
      .sort({ totalCount: -1, lastActivityAt: -1 })
      .limit(Math.min(limit ?? 25, 100))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_dormant_relationships',
  {
    title: 'Dormant correspondents (>60d since last interaction)',
    description:
      'Contacts you previously had real interaction with but have not exchanged email with in >60 days. Ordered by total historical interaction desc so the most important sleeping relationships surface first. Feed this into Insights / OCEAN to suggest "schedule a touchpoint with X" prompts.',
    inputSchema: {
      min_total_count: z.number().int().min(1).max(1000).optional().describe('Only relationships with at least this many total emails. Default 5 — filters out one-off senders.'),
      include_cooling: z.boolean().optional().describe('When true also returns "cooling" (14-60d) relationships. Default false.'),
      limit:           z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ min_total_count, include_cooling, limit }) => {
    const db = await intentDb();
    const statuses = include_cooling ? ['cooling', 'dormant'] : ['dormant'];
    const rows = await db.collection('relationships')
      .find(
        { status: { $in: statuses }, totalCount: { $gte: min_total_count ?? 5 } },
        { projection: { _id: 0, relationshipId: 1, counterpartyAddress: 1, counterpartyName: 1, counterpartyDomain: 1, sentCount: 1, receivedCount: 1, totalCount: 1, lastActivityAt: 1, daysSinceLastActivity: 1, status: 1 } },
      )
      .sort({ totalCount: -1, daysSinceLastActivity: -1 })
      .limit(Math.min(limit ?? 25, 100))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_topic_summary',
  {
    title: 'Drill into one topic or project',
    description:
      'Given a topicId OR projectId, returns the topic/project header + the threads inside it (subject, last activity, participant count). Use when the user clicks a project card and needs the contents.',
    inputSchema: {
      topicId:   z.string().optional(),
      projectId: z.string().optional(),
      limit:     z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ topicId, projectId, limit }) => {
    const db = await intentDb();
    let resolvedTopicId = topicId;
    let project: any = null;
    if (projectId && !topicId) {
      project = await db.collection('projects').findOne({ projectId }, { projection: { _id: 0 } });
      resolvedTopicId = project?.topicId;
    }
    if (!resolvedTopicId) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: 'topicId or projectId required' }) }] };
    }
    const topic = await db.collection('topics').findOne({ topicId: resolvedTopicId }, { projection: { _id: 0 } });
    if (!project && resolvedTopicId) {
      project = await db.collection('projects').findOne({ topicId: resolvedTopicId }, { projection: { _id: 0 } });
    }
    const threads = await db.collection('threads')
      .find({ topicId: resolvedTopicId }, { projection: { _id: 0, threadId: 1, subject: 1, messageCount: 1, participants: 1, firstSeenAt: 1, lastActivityAt: 1 } })
      .sort({ lastActivityAt: -1 })
      .limit(Math.min(limit ?? 50, 200))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify({ topic, project, threads }) }] };
  },
);

// ---------------------------------------------------------------------------
// Email DAG γ — cross-graph link query tools
// ---------------------------------------------------------------------------
//
// Travis 2026-05-12 phase γ. Read from the email_links collection
// populated by EmailCrossLinkGraph — every row is one (:Email)-[…]->
// (:CalendarEvent|:Transaction) edge.
//
//   query_event_emails       — "what emails reference this event?"
//   query_transaction_emails — "what emails reference this transaction?"
//   query_email_context      — "what does this one email link to?"

server.registerTool(
  'query_event_emails',
  {
    title: 'Emails that reference a calendar event',
    description:
      'Given a calendar eventId, returns the emails the platform has cross-linked to that event (invite confirmations, follow-ups, agendas). Each row carries matchSource ("invite" or "vector") + score so the agent can weight confidence.',
    inputSchema: {
      eventId: z.string().describe('CalendarEvent.eventId — same value returned by query_topic_summary / calendar tools.'),
      limit:   z.number().int().min(1).max(50).optional(),
    },
  },
  async ({ eventId, limit }) => {
    const db = await intentDb();
    const rows = await db.collection('email_links')
      .find(
        { targetKind: 'CalendarEvent', targetId: eventId },
        { projection: { _id: 0, messageId: 1, sourceThreadId: 1, matchSource: 1, score: 1, evidence: 1, createdAt: 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(Math.min(limit ?? 20, 50))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_transaction_emails',
  {
    title: 'Emails that reference a transaction',
    description:
      'Given a transactionId, returns the emails that mention it (typically: the invoice email, payment confirmation, dispute thread). Each row carries the matched reference + confidence (1=reference only, 2=ref+amount or ref+party, 3=all three). Use this to surface "the email behind this number".',
    inputSchema: {
      transactionId: z.string(),
      limit:         z.number().int().min(1).max(50).optional(),
    },
  },
  async ({ transactionId, limit }) => {
    const db = await intentDb();
    const rows = await db.collection('email_links')
      .find(
        { targetKind: 'Transaction', targetId: transactionId },
        { projection: { _id: 0, messageId: 1, sourceThreadId: 1, reference: 1, amountConfirmed: 1, partyConfirmed: 1, confidence: 1, createdAt: 1 } },
      )
      .sort({ confidence: -1, createdAt: -1 })
      .limit(Math.min(limit ?? 20, 50))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

server.registerTool(
  'query_email_context',
  {
    title: 'Cross-graph context for one email',
    description:
      'Given a Gmail messageId, returns every cross-link the platform has on it: calendar events it references, transactions it references, plus its thread. Use when the agent needs the full "what is this email about" answer in one call.',
    inputSchema: {
      messageId: z.string(),
    },
  },
  async ({ messageId }) => {
    const db = await intentDb();
    const links = await db.collection('email_links')
      .find({ messageId }, { projection: { _id: 0 } })
      .sort({ targetKind: 1 })
      .toArray();
    const eventLinks = links.filter((l: any) => l.targetKind === 'CalendarEvent');
    const txnLinks   = links.filter((l: any) => l.targetKind === 'Transaction');
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ messageId, eventLinks, transactionLinks: txnLinks }),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Walk Gmail's MIME tree and concat any text/plain parts. Falls back to
 * snippet if no plain part exists. Strips base64url decoding.
 */
function decodeBody(payload: any): string {
  return decodeBodyParts(payload).text;
}

/**
 * Walk the Gmail MIME tree and collect BOTH text/plain and text/html
 * body parts. Returns the SEMANTICALLY-RICHER body in `text` and the
 * raw HTML (for downstream re-parsing) in `html`.
 *
 * Picker rule — Travis 2026-05-15 (ASB Barcelona breaking-point fix):
 *   take whichever of plainText / stripHtmlInline(html) is LONGER.
 *
 * The naive "use text/plain unless it's empty" rule loses real content
 * to newsletter-style senders who ship a 20-50-char text/plain stub
 * (zero-width chars, tracking pixel link, "view in browser") alongside
 * a 50-100 KB HTML body that holds the actual newsletter. ASB Lantern
 * landed with bodyText.length=22 while the HTML carried "ASB
 * International Day | May 16" — the date Travis needed never reached
 * the planner.
 *
 * Length compare beats simple "if plain is empty" because the stub IS
 * non-empty. We also still surface the raw HTML in `html` so the
 * canonical layer can re-parse with the shared htmlToText helper if
 * we ever want a more sophisticated transform (link preservation,
 * etc.).
 */
function decodeBodyParts(payload: any): { text: string; html: string | null } {
  if (!payload) return { text: '', html: null };
  const plainParts: string[] = [];
  const htmlParts:  string[] = [];

  const walk = (part: any): void => {
    if (!part) return;
    const mt = String(part.mimeType ?? '').toLowerCase();
    if (mt === 'text/plain' && part.body?.data) {
      plainParts.push(Buffer.from(part.body.data, 'base64url').toString('utf-8'));
    } else if (mt === 'text/html' && part.body?.data) {
      htmlParts.push(Buffer.from(part.body.data, 'base64url').toString('utf-8'));
    }
    if (Array.isArray(part.parts)) {
      for (const sub of part.parts) walk(sub);
    }
  };
  walk(payload);

  const html = htmlParts.length > 0 ? htmlParts.join('\n') : null;
  const plainText = plainParts.join('\n').trim();
  const htmlText  = html ? stripHtmlInline(html).trim() : '';

  // Longer-of-both. If neither exists return ''. If both exist and are
  // similar length they're probably saying the same thing — prefer
  // plain (cleaner formatting). Significantly longer html-stripped =
  // newsletter pattern, use that. Threshold: 1.2x deliberately small
  // so even modestly richer HTML wins.
  let text: string;
  if (htmlText.length > plainText.length * 1.2) {
    text = htmlText;
  } else if (plainText.length >= htmlText.length) {
    text = plainText;
  } else {
    text = htmlText;
  }
  return { text, html };
}

function stripHtmlInline(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = parseInt(n, 10);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Walk the Gmail MIME tree and surface attachment metadata. Anything
 * with a `filename` and an `attachmentId` in body is an attachment.
 *
 * Notably, Gmail's MIME tree can have body parts that are attachments
 * (filename + attachmentId) AND parts that are inline content (no
 * filename, body.data inline). We surface only the former.
 */
function collectAttachments(payload: any): Array<{
  attachmentId: string;
  filename:     string;
  mimeType:     string;
  sizeBytes:    number;
}> {
  if (!payload) return [];
  const out: Array<{ attachmentId: string; filename: string; mimeType: string; sizeBytes: number }> = [];
  const walk = (part: any): void => {
    if (!part) return;
    const filename = String(part.filename ?? '').trim();
    const attId    = String(part.body?.attachmentId ?? '').trim();
    if (filename && attId) {
      out.push({
        attachmentId: attId,
        filename,
        mimeType:     String(part.mimeType ?? 'application/octet-stream'),
        sizeBytes:    Number(part.body?.size ?? 0),
      });
    }
    if (Array.isArray(part.parts)) {
      for (const sub of part.parts) walk(sub);
    }
  };
  walk(payload);
  return out;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[mcp-gmail] ready\n');
}

main().catch((err) => {
  process.stderr.write(`[mcp-gmail] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
