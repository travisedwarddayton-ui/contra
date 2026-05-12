/**
 * Voyage AI embedding generation.
 *
 * Two models in use:
 *   - voyage-3-lite     (512-dim)  default, ops/business text, conversation RAG
 *   - voyage-finance-2  (1024-dim) financial integrations (Travis 2026-05-12)
 *
 * Caller picks the model. For finance flows do NOT call generateEmbedding()
 * with the default; route through src/core/embeddings/policy.ts which
 * enforces voyage-finance-2 for finance/payments/banking integrations.
 *
 * Vectors live on FalkorDB nodes + (for finance) the Mongo transactions
 * collection. No Qdrant.
 */

import {
  EMBEDDING_MODEL_DEFAULT,
} from './embeddings/policy.js';

const VOYAGE_API_URL = 'https://api.voyageai.com/v1/embeddings';
const BATCH_SIZE     = 128; // Voyage max per request

function apiKey(): string {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY env var is required');
  return key;
}

interface VoyageResponse {
  data: Array<{ embedding: number[]; index: number }>;
  usage: { total_tokens: number };
}

interface EmbedOpts {
  /** Voyage model id. Defaults to voyage-3-lite for backwards compat
   *  with the conversation-RAG path. Finance callers MUST pass
   *  'voyage-finance-2' (use pickEmbeddingModel from ./embeddings/policy). */
  model?: string;
}

async function voyageEmbed(
  texts: string[],
  inputType: 'document' | 'query' = 'document',
  model: string = EMBEDDING_MODEL_DEFAULT,
): Promise<number[][]> {
  const res = await fetch(VOYAGE_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type':  'application/json',
      'Authorization': `Bearer ${apiKey()}`,
    },
    body: JSON.stringify({
      model,
      input: texts,
      input_type: inputType,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Voyage AI error ${res.status} on model '${model}': ${body}`);
  }

  const json = (await res.json()) as VoyageResponse;
  // Voyage returns results in the same order as input
  return json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
}

/**
 * Embed a single document text. Defaults to voyage-3-lite. Pass
 * `{ model: 'voyage-finance-2' }` (or the constant from policy.ts) for
 * any financial-integration ingest.
 */
export async function generateEmbedding(text: string, opts: EmbedOpts = {}): Promise<number[]> {
  const [vec] = await voyageEmbed([text], 'document', opts.model);
  return vec;
}

/**
 * Embed a query string (different `input_type` = slightly different
 * representation). Use this when embedding a user question before
 * vector search. Must use the SAME model as the corpus was embedded
 * with, or cosine similarity is meaningless.
 */
export async function generateQueryEmbedding(text: string, opts: EmbedOpts = {}): Promise<number[]> {
  const [vec] = await voyageEmbed([text], 'query', opts.model);
  return vec;
}

/**
 * Embed multiple document texts in batches of 128. Same-order output.
 * Pass `opts.model` to switch models for finance ingests.
 */
export async function generateEmbeddingsBatch(texts: string[], opts: EmbedOpts = {}): Promise<number[][]> {
  if (texts.length === 0) return [];

  const results: number[][] = new Array(texts.length);

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const slice = texts.slice(i, i + BATCH_SIZE);
    const vecs  = await voyageEmbed(slice, 'document', opts.model);
    for (let j = 0; j < vecs.length; j++) {
      results[i + j] = vecs[j];
    }
  }

  return results;
}
