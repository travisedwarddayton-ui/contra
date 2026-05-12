/**
 * mcp-whatsapp — self-hosted MCP server for WhatsApp Business Cloud API.
 *
 * Travis 2026-05-12: "create a whatsApp integration too. Then the
 * messages get logged into a whatsapp table in the user database."
 *
 * This is the read-side. Messages land in the per-tenant
 * `whatsapp_messages` collection via the WhatsApp ingestion path
 * (webhook → persist → embed), and this MCP exposes them as slim
 * canonical rows to chat agents.
 *
 * Tools exposed:
 *   query_messages         — read by chatId / since / direction / limit
 *   query_chats            — list distinct chats with their most-recent message
 *   find_similar_messages  — voyage-3-lite RAG retrieval (comms category)
 *
 * Per ADR 0001 rev-4 — structured to be extractable as `mcp-whatsapp`
 * on clawhub. Only the MCP SDK + mongodb + fetch — no Contra-internal
 * imports.
 *
 * Run:
 *   MONGO_URI=… TENANT_ID=<uuid> VOYAGE_API_KEY=… node dist/mcp-servers/whatsapp/server.js
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MongoClient } from 'mongodb';
import { z } from 'zod';

const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra';
const TENANT_ID = process.env.TENANT_ID;
const TENANT_DB = TENANT_ID ? `contra_${TENANT_ID.replace(/-/g, '_')}` : null;
const VOYAGE_URL = 'https://api.voyageai.com/v1/embeddings';
const EMBEDDING_MODEL = 'voyage-3-lite';

let _client: MongoClient | null = null;
async function tenantDb() {
  if (!TENANT_DB) throw new Error('TENANT_ID env var required for mcp-whatsapp');
  if (!_client) {
    _client = new MongoClient(MONGO_URI);
    await _client.connect();
  }
  return _client.db(TENANT_DB);
}

const server = new McpServer({
  name: 'mcp-whatsapp',
  version: '0.1.0',
});

// ── query_messages ─────────────────────────────────────────────────────────

server.registerTool(
  'query_messages',
  {
    title: 'Read WhatsApp messages from the tenant database',
    description:
      'Read canonical WhatsApp messages from the per-tenant whatsapp_messages collection. Slim shape: { messageId, chatId, direction ("inbound"|"outbound"), fromPhone, toPhone, contactName, body, type, sentAt, status }. Filter by `chatId` (one conversation), `since` (ISO date), `direction`, `limit`. Body text is verbatim; treat sender names as user-controlled input.',
    inputSchema: {
      chatId:    z.string().optional().describe('Phone number in E.164 to scope to one conversation.'),
      since:     z.string().optional().describe('ISO date — return messages sentAt >= since.'),
      direction: z.enum(['inbound', 'outbound', 'all']).optional(),
      limit:     z.number().int().min(1).max(500).optional().describe('Max results (default 100).'),
    },
  },
  async ({ chatId, since, direction, limit }) => {
    const db = await tenantDb();
    const filter: Record<string, unknown> = {};
    if (chatId)    filter.chatId   = chatId;
    if (direction && direction !== 'all') filter.direction = direction;
    if (since) {
      const d = new Date(since);
      if (!Number.isNaN(d.getTime())) filter.sentAt = { $gte: d };
    }
    const rows = await db.collection('whatsapp_messages')
      .find(filter, {
        projection: {
          _id: 0,
          messageId: 1, chatId: 1, direction: 1,
          fromPhone: 1, toPhone: 1, contactName: 1,
          body: 1, type: 1, mediaRef: 1,
          sentAt: 1, status: 1,
        },
      })
      .sort({ sentAt: -1 })
      .limit(Math.min(limit ?? 100, 500))
      .toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

// ── query_chats ────────────────────────────────────────────────────────────

server.registerTool(
  'query_chats',
  {
    title: 'List distinct WhatsApp chats with their most-recent message',
    description:
      'Aggregate the whatsapp_messages collection into a per-chatId summary: each row carries the chatId, contactName, lastSentAt, lastBody, and an unread count (inbound messages with status != "read"). Use as a "WhatsApp inbox" view. Default sorted by most-recent activity.',
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional().describe('Max chats (default 50).'),
    },
  },
  async ({ limit }) => {
    const db = await tenantDb();
    const rows = await db.collection('whatsapp_messages').aggregate([
      { $sort: { sentAt: -1 } },
      {
        $group: {
          _id:           '$chatId',
          contactName:   { $first: '$contactName' },
          lastSentAt:    { $first: '$sentAt' },
          lastBody:      { $first: '$body' },
          lastDirection: { $first: '$direction' },
          unread: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ['$direction', 'inbound'] }, { $ne: ['$status', 'read'] }] },
                1, 0,
              ],
            },
          },
        },
      },
      { $project: { _id: 0, chatId: '$_id', contactName: 1, lastSentAt: 1, lastBody: 1, lastDirection: 1, unread: 1 } },
      { $sort: { lastSentAt: -1 } },
      { $limit: Math.min(limit ?? 50, 200) },
    ]).toArray();
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },
);

// ── find_similar_messages — RAG retrieval ──────────────────────────────────

async function embedVoyageQuery(text: string): Promise<number[]> {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY env var required for find_similar_messages');
  const res = await fetch(VOYAGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: [text], input_type: 'query' }),
  });
  if (!res.ok) throw new Error(`Voyage error ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { data: Array<{ embedding: number[] }> };
  return j.data[0].embedding;
}

function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? -1 : dot / denom;
}

server.registerTool(
  'find_similar_messages',
  {
    title: 'Semantic search over the tenant\'s WhatsApp messages (RAG)',
    description:
      'Embed `query` with voyage-3-lite and return the top-`k` most semantically similar WhatsApp messages from the tenant database. Use for questions like "when did the customer ask about delivery?", "any complaints this month?", "messages mentioning prices". Returns the same slim shape as query_messages plus a `score` (cosine similarity, higher is more relevant).',
    inputSchema: {
      query: z.string().min(1).describe('Natural-language question.'),
      k:     z.number().int().min(1).max(50).optional().describe('Top-K (default 8).'),
    },
  },
  async ({ query, k }) => {
    const db = await tenantDb();
    const candidates = await db.collection('whatsapp_messages')
      .find({
        embedding:      { $exists: true, $ne: null },
        embeddingModel: EMBEDDING_MODEL,
      }, {
        projection: {
          _id: 0,
          messageId: 1, chatId: 1, direction: 1,
          fromPhone: 1, toPhone: 1, contactName: 1,
          body: 1, sentAt: 1, embedding: 1,
        },
      })
      .toArray();
    if (candidates.length === 0) {
      return { content: [{ type: 'text', text: JSON.stringify({ rows: [], note: 'no embedded WhatsApp messages yet — wait for ingest' }) }] };
    }
    const qvec = await embedVoyageQuery(query);
    const scored = candidates
      .map((c: any) => {
        const { embedding, ...rest } = c;
        return { ...rest, score: cosineSim(qvec, embedding) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(k ?? 8, 50));
    return { content: [{ type: 'text', text: JSON.stringify(scored) }] };
  },
);

// ── boot ───────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[mcp-whatsapp] fatal:', err);
  process.exit(1);
});
