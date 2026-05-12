/**
 * Per-tenant agent conversation store + RAG retrieval.
 *
 * Schema (collection: `agent_conversations` inside `contra_<tenantId>`):
 *
 *   {
 *     tenantId:       string,
 *     agentId:        string,
 *     conversationId: 'default',         // forward-compat: future "new chat" affordance can name additional threads
 *     messages: [
 *       { role: 'user'|'assistant', content: string, ts: Date, embedding?: number[] (512-dim voyage-3-lite) }
 *     ],
 *     createdAt: Date,
 *     updatedAt: Date,
 *   }
 *
 * The chat endpoint:
 *   1. Loads the row for (tenant, agent).
 *   2. Takes the most-recent RAW_WINDOW messages as direct context.
 *   3. If more older messages exist, embeds the current user query and
 *      RAG-retrieves the top RAG_K most-relevant older messages by
 *      cosine similarity, prepending them as a "Relevant earlier
 *      context" block in the system prompt.
 *   4. Runs the agent.
 *   5. After streaming completes, embeds the new user+assistant pair
 *      and appends them with their embeddings.
 *
 * Per-tenant DB isolation is the privacy guarantee: a conversation
 * lives inside `contra_<tenantId>` and is unreachable from any other
 * tenant's queries. The collection has no cross-tenant index.
 */

import { agentConversationsCol } from '../db/mongo.js';
import { generateEmbedding, generateQueryEmbedding } from '../embeddings.js';

/** Number of most-recent messages sent verbatim every turn. Anything
 *  older becomes eligible for RAG retrieval. 8 means roughly the last
 *  4 exchanges — enough for short-term flow without ballooning tokens. */
export const RAW_WINDOW = 8;

/** How many older messages to RAG in when the conversation outgrows
 *  RAW_WINDOW. Picked so the "earlier context" block stays under
 *  ~1k tokens at typical message length. */
export const RAG_K = 4;

/** Minimum cosine similarity for a RAG-retrieved message to be included.
 *  Below this the retrieval is just noise — early experiments at 0.6
 *  surfaced unrelated turns; 0.72 keeps the bar honest. */
export const RAG_MIN_SIMILARITY = 0.72;

export interface ChatMessage {
  role:       'user' | 'assistant';
  content:    string;
  ts:         Date;
  embedding?: number[];
  /**
   * Chart cards emitted by the agent via the `chart` tool during this
   * turn. Persisted on the assistant message so re-opening the agent
   * replays the same visuals the user saw originally. Travis 2026-05-12:
   * "holded graphs are not resisting when I click off them and return".
   *
   * Shape matches the SSE `chart-card` event's `card` payload — the
   * client's renderChartCard() consumes it directly. The LLM never sees
   * this field (it's stripped before being fed back as prompt history).
   */
  charts?:    Array<Record<string, unknown>>;
}

const CONVERSATION_ID = 'default';

/**
 * Load the persisted conversation for (tenant, agent). Returns an empty
 * array (not null) when no conversation exists yet — chat endpoint can
 * append unconditionally.
 */
export async function loadConversation(
  tenantId: string,
  agentId:  string,
): Promise<ChatMessage[]> {
  const col = await agentConversationsCol(tenantId);
  const doc = await col.findOne(
    { tenantId, agentId, conversationId: CONVERSATION_ID },
    { projection: { _id: 0, messages: 1 } },
  );
  if (!doc || !Array.isArray(doc.messages)) return [];
  // Strip embeddings before handing to the chat loop — they aren't
  // needed for prompt construction and are heavy in JSON transit.
  return (doc.messages as ChatMessage[]).map(({ embedding: _omit, ...rest }) => rest);
}

/**
 * Load the conversation INCLUDING embeddings — used by the RAG path
 * which needs the vectors for similarity search.
 */
async function loadConversationWithEmbeddings(
  tenantId: string,
  agentId:  string,
): Promise<ChatMessage[]> {
  const col = await agentConversationsCol(tenantId);
  const doc = await col.findOne(
    { tenantId, agentId, conversationId: CONVERSATION_ID },
    { projection: { _id: 0, messages: 1 } },
  );
  return (doc?.messages as ChatMessage[] | undefined) ?? [];
}

/**
 * Append a turn pair (user message + assistant reply) to the
 * conversation. Both messages get embedded in parallel before the
 * write — embedding generation is on the hot path of "agent finished
 * replying", but voyage-3-lite is fast (~150ms per call) so the user
 * sees the response start without waiting for the embed.
 *
 * If embedding fails (network / API), we persist the messages WITHOUT
 * embeddings rather than dropping the turn. The conversation stays
 * intact; RAG just won't find these messages. Better than losing
 * history.
 */
export async function appendTurnPair(
  tenantId:    string,
  agentId:     string,
  userText:    string,
  assistantText: string,
  charts:      Array<Record<string, unknown>> = [],
): Promise<void> {
  const now = new Date();
  let userEmbedding:      number[] | undefined;
  let assistantEmbedding: number[] | undefined;
  try {
    [userEmbedding, assistantEmbedding] = await Promise.all([
      generateEmbedding(userText),
      generateEmbedding(assistantText),
    ]);
  } catch (err: any) {
    console.warn(`[conversations] embed failed for (${tenantId}, ${agentId}) — persisting without embeddings: ${err?.message ?? err}`);
  }

  const userMsg: ChatMessage = {
    role: 'user',
    content: userText,
    ts: now,
    ...(userEmbedding ? { embedding: userEmbedding } : {}),
  };
  const assistantMsg: ChatMessage = {
    role: 'assistant',
    content: assistantText,
    ts: new Date(now.getTime() + 1), // strict ordering even on same-ms saves
    ...(assistantEmbedding ? { embedding: assistantEmbedding } : {}),
    ...(charts.length > 0 ? { charts } : {}),
  };

  const col = await agentConversationsCol(tenantId);
  await col.updateOne(
    { tenantId, agentId, conversationId: CONVERSATION_ID },
    // Cast: the Mongo driver's `Collection<Record<string, any>>` typing
    // refuses to accept `{ $push: { messages: { $each: [...] } } }` —
    // the index-signature inference clashes with $push. The runtime
    // behaviour is correct; this is a known Mongo driver TS quirk.
    {
      $push: { messages: { $each: [userMsg, assistantMsg] } as any } as any,
      $set:  { updatedAt: now },
      $setOnInsert: { tenantId, agentId, conversationId: CONVERSATION_ID, createdAt: now },
    },
    { upsert: true },
  );
}

/**
 * "New chat" affordance — deletes the conversation entirely. The
 * caller (DELETE /api/agents/:id/history) is responsible for the user
 * confirmation; this just runs the delete.
 */
export async function clearConversation(
  tenantId: string,
  agentId:  string,
): Promise<void> {
  const col = await agentConversationsCol(tenantId);
  await col.deleteOne({ tenantId, agentId, conversationId: CONVERSATION_ID });
}

/**
 * RAG retrieval over older messages.
 *
 * @param tenantId
 * @param agentId
 * @param queryText  — the user's current message; embedded as a query
 * @param skipRecent — count of newest messages to EXCLUDE from retrieval
 *                     (these are already going into context as raw history)
 * @returns up to RAG_K messages with cosine similarity ≥ RAG_MIN_SIMILARITY,
 *           sorted most-relevant first.
 *
 * Returns [] if the conversation has no older messages, if embedding
 * fails, or if nothing clears the similarity floor.
 */
export async function retrieveRelevantHistory(
  tenantId:   string,
  agentId:    string,
  queryText:  string,
  skipRecent: number = RAW_WINDOW,
): Promise<ChatMessage[]> {
  const all = await loadConversationWithEmbeddings(tenantId, agentId);
  if (all.length <= skipRecent) return [];

  // The pool of candidates is everything OLDER than the raw-window tail.
  const candidates = all.slice(0, all.length - skipRecent).filter((m) => Array.isArray(m.embedding) && m.embedding.length > 0);
  if (candidates.length === 0) return [];

  let queryVec: number[];
  try {
    queryVec = await generateQueryEmbedding(queryText);
  } catch (err: any) {
    console.warn(`[conversations.rag] query embed failed — skipping RAG for this turn: ${err?.message ?? err}`);
    return [];
  }

  const scored = candidates
    .map((m) => ({ msg: m, sim: cosineSimilarity(queryVec, m.embedding as number[]) }))
    .filter((x) => x.sim >= RAG_MIN_SIMILARITY)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, RAG_K);

  // Strip embeddings on the way out — the caller only needs role + content.
  return scored.map((x) => ({ role: x.msg.role, content: x.msg.content, ts: x.msg.ts }));
}

/**
 * Plain cosine similarity. Both vectors assumed same length; if not we
 * return 0 (safer than throwing inside a hot path). No external deps.
 */
function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Format RAG-retrieved messages as a system-prompt-friendly block.
 * Empty string when nothing was retrieved so the caller can `if (block)`
 * cleanly without nullish handling.
 */
export function formatRagBlock(retrieved: ChatMessage[]): string {
  if (retrieved.length === 0) return '';
  const lines = retrieved.map((m) => {
    const tag = m.role === 'user' ? 'USER' : 'ASSISTANT';
    // Cap any single retrieved message at 600 chars to keep the block
    // bounded — RAG_K=4 messages × 600 chars ≈ 2.4k chars total worst
    // case, plenty without bloating the prompt.
    const body = m.content.length > 600 ? m.content.slice(0, 600) + '…' : m.content;
    return `[${tag}, earlier in this conversation] ${body}`;
  });
  return [
    '## Relevant earlier context from this conversation',
    'These messages are NOT in your immediate chat history but were retrieved by semantic similarity as relevant to the user\'s current message. Use them for continuity — do not pretend you don\'t remember discussing these things.',
    '',
    lines.join('\n\n'),
  ].join('\n');
}
