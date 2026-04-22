/**
 * Reranker client.
 *
 * Abstracts the semantic-scoring step so we can swap Cohere / Voyage / a
 * local cross-encoder without touching the optimizer. The optimizer cares
 * about one method: rerank(query, docs) → [{id, score}].
 *
 * Requires a COHERE_API_KEY (or VOYAGE_API_KEY) in env for the hosted impls.
 */

export interface RerankDocument {
  id:   string;
  text: string;
}

export interface RerankResult {
  id:    string;
  score: number;   // 0..1 normalised relevance
  rank:  number;   // 1-indexed
}

export interface Reranker {
  rerank(params: {
    query:     string;
    documents: RerankDocument[];
    topK?:     number;
  }): Promise<RerankResult[]>;
}

// ---------------------------------------------------------------------------
// Cohere Rerank 3.5 (multilingual — handles Spanish inbox well)
// ---------------------------------------------------------------------------

export class CohereReranker implements Reranker {
  constructor(
    private readonly apiKey: string,
    private readonly model:  string = 'rerank-v3.5',
  ) {}

  async rerank({ query, documents, topK }: {
    query:     string;
    documents: RerankDocument[];
    topK?:     number;
  }): Promise<RerankResult[]> {
    if (documents.length === 0) return [];

    const res = await fetch('https://api.cohere.com/v2/rerank', {
      method: 'POST',
      headers: {
        Authorization:  `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model:     this.model,
        query,
        documents: documents.map(d => d.text),
        top_n:     topK ?? documents.length,
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Cohere rerank ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      results: Array<{ index: number; relevance_score: number }>;
    };

    return data.results.map((r, i) => ({
      id:    documents[r.index].id,
      score: r.relevance_score,
      rank:  i + 1,
    }));
  }
}

// ---------------------------------------------------------------------------
// Voyage rerank-2.5 (alternative — equivalent quality, different vendor)
// ---------------------------------------------------------------------------

export class VoyageReranker implements Reranker {
  constructor(
    private readonly apiKey: string,
    private readonly model:  string = 'rerank-2.5',
  ) {}

  async rerank({ query, documents, topK }: {
    query:     string;
    documents: RerankDocument[];
    topK?:     number;
  }): Promise<RerankResult[]> {
    if (documents.length === 0) return [];

    const res = await fetch('https://api.voyageai.com/v1/rerank', {
      method: 'POST',
      headers: {
        Authorization:  `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model:     this.model,
        query,
        documents: documents.map(d => d.text),
        top_k:     topK ?? documents.length,
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Voyage rerank ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      data: Array<{ index: number; relevance_score: number }>;
    };

    return data.data.map((r, i) => ({
      id:    documents[r.index].id,
      score: r.relevance_score,
      rank:  i + 1,
    }));
  }
}

// ---------------------------------------------------------------------------
// Factory — select impl from env
// ---------------------------------------------------------------------------

export function makeReranker(): Reranker | null {
  if (process.env.COHERE_API_KEY)  return new CohereReranker(process.env.COHERE_API_KEY);
  if (process.env.VOYAGE_API_KEY)  return new VoyageReranker(process.env.VOYAGE_API_KEY);
  return null;  // caller falls back to signals-only ranking
}
