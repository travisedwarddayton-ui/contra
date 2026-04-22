import { createClient, Graph } from 'falkordb';
import { ENTITIES } from './schema.js';

// ---------------------------------------------------------------------------
// Client singleton
// ---------------------------------------------------------------------------

let _client: ReturnType<typeof createClient> | null = null;

async function getClient(): Promise<ReturnType<typeof createClient>> {
  if (_client) return _client;

  const host = process.env.FALKORDB_HOST || 'localhost';
  const port = parseInt(process.env.FALKORDB_PORT || '6379', 10);
  const password = process.env.FALKORDB_PASSWORD || undefined;

  _client = createClient({
    socket: { host, port },
    ...(password ? { password } : {}),
  });

  _client.on('error', (err: Error) => {
    console.error('[falkordb] Redis client error (non-fatal):', err.message);
  });

  await _client.connect().catch((err: Error) => {
    console.warn('[falkordb] Initial connect failed (will retry):', err.message);
  });

  return _client;
}

// ---------------------------------------------------------------------------
// Graph name helper
// ---------------------------------------------------------------------------

export function graphName(tenantId: string): string {
  return `db_${tenantId.replace(/[^a-zA-Z0-9]/g, '_')}`;
}

// ---------------------------------------------------------------------------
// Result parser — handles both array-style and iterable results
// ---------------------------------------------------------------------------

export function parseResult<T>(result: any): T[] {
  if (!result) return [];

  // FalkorDB v4 returns an object with a data array and header
  if (result && typeof result === 'object' && Array.isArray(result.data)) {
    return result.data as T[];
  }

  // Iterable result
  if (result && typeof result[Symbol.iterator] === 'function') {
    const rows: T[] = [];
    for (const record of result) {
      rows.push(record as T);
    }
    return rows;
  }

  // Fallback: try treating as array directly
  if (Array.isArray(result)) {
    return result as T[];
  }

  return [];
}

// ---------------------------------------------------------------------------
// Graph accessors
// ---------------------------------------------------------------------------

export async function getGraph(tenantId: string): Promise<Graph> {
  const client = await getClient();
  const name = graphName(tenantId);
  return new Graph(client as any, name);
}

export async function graphQuery<T>(
  tenantId: string,
  cypher: string,
  params?: Record<string, any>,
): Promise<T[]> {
  const graph = await getGraph(tenantId);
  const result = await graph.query(cypher, params ? { params } : undefined);
  return parseResult<T>(result);
}

export async function graphWrite(
  tenantId: string,
  cypher: string,
  params?: Record<string, any>,
): Promise<void> {
  const graph = await getGraph(tenantId);
  await graph.query(cypher, params ? { params } : undefined);
}

// ---------------------------------------------------------------------------
// Tenant graph initialization
// ---------------------------------------------------------------------------

export async function initTenantGraph(tenantId: string): Promise<void> {
  const graph = await getGraph(tenantId);

  // Deduplicate: multiple entities can share a graph label
  const indexedLabels = new Set<string>();

  for (const entity of ENTITIES) {
    const label = entity.graphLabel;
    const key = `${label}:${entity.graphKey}`;

    // FK index — graphKey mirrors the MongoDB PK value
    if (!indexedLabels.has(key)) {
      try {
        await graph.query(`CREATE INDEX ON :${label}(${entity.graphKey})`);
      } catch (_) { /* already exists */ }
      indexedLabels.add(key);
    }

    // Extra property indexes declared in schema
    for (const prop of entity.graphIndexes ?? []) {
      const propKey = `${label}:${prop}`;
      if (!indexedLabels.has(propKey)) {
        try {
          await graph.query(`CREATE INDEX ON :${label}(${prop})`);
        } catch (_) {}
        indexedLabels.add(propKey);
      }
    }

    // Vector embedding index for entities that have embeddings
    if (entity.vectorEmbedding && !indexedLabels.has(`${label}:embedding`)) {
      try {
        await graph.query(
          `CREATE VECTOR INDEX FOR (n:${label}) ON (n.embedding) OPTIONS {dimension: 512, similarityFunction: 'cosine'}`,
        );
      } catch (_) { /* already exists */ }
      indexedLabels.add(`${label}:embedding`);
    }
  }

  console.log(`[graph] Tenant graph initialized: ${graphName(tenantId)}`);
}

// ---------------------------------------------------------------------------
// Tenant graph teardown
// ---------------------------------------------------------------------------

export async function deleteTenantGraph(tenantId: string): Promise<void> {
  const name = graphName(tenantId);
  try {
    const graph = await getGraph(tenantId);
    await graph.query(`CALL db.deleteGraph('${name}')`);
    console.log(`[graph] Tenant graph deleted: ${name}`);
  } catch (err: any) {
    console.warn(`[graph] Could not delete graph ${name}:`, err?.message);
  }
}
