/**
 * Voyage AI embedding generation
 * Model: voyage-3-lite (512-dim) — fast, cheap, good for ops/business text
 * Used at ingest time; vectors stored on FalkorDB nodes.
 * Agents query via FalkorDB vector index — no Qdrant, no separate vector store.
 */

const VOYAGE_API_URL = 'https://api.voyageai.com/v1/embeddings';
const VOYAGE_MODEL    = 'voyage-3-lite';
const BATCH_SIZE      = 128; // Voyage max per request

function apiKey(): string {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY env var is required');
  return key;
}

interface VoyageResponse {
  data: Array<{ embedding: number[]; index: number }>;
  usage: { total_tokens: number };
}

async function voyageEmbed(
  texts: string[],
  inputType: 'document' | 'query' = 'document',
): Promise<number[][]> {
  const res = await fetch(VOYAGE_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey()}`,
    },
    body: JSON.stringify({
      model: VOYAGE_MODEL,
      input: texts,
      input_type: inputType,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Voyage AI error ${res.status}: ${body}`);
  }

  const json = (await res.json()) as VoyageResponse;
  // Voyage returns results in the same order as input
  return json.data.sort((a, b) => a.index - b.index).map(d => d.embedding);
}

/**
 * Embed a single document text.
 */
export async function generateEmbedding(text: string): Promise<number[]> {
  const [vec] = await voyageEmbed([text], 'document');
  return vec;
}

/**
 * Embed a query string (different input_type = slightly different representation).
 * Use this when embedding a user question before vector search.
 */
export async function generateQueryEmbedding(text: string): Promise<number[]> {
  const [vec] = await voyageEmbed([text], 'query');
  return vec;
}

/**
 * Embed multiple document texts in batches of 128.
 * Returns vectors in the same order as input.
 */
export async function generateEmbeddingsBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const results: number[][] = new Array(texts.length);

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const slice = texts.slice(i, i + BATCH_SIZE);
    const vecs  = await voyageEmbed(slice, 'document');
    for (let j = 0; j < vecs.length; j++) {
      results[i + j] = vecs[j];
    }
  }

  return results;
}
