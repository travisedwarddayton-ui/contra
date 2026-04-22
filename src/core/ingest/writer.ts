/**
 * Canonical ingest writer
 *
 * Handles the two-phase write for every entity:
 *   1. Upsert full record into MongoDB (tenant DB, canonical collection)
 *   2. Upsert thin node into FalkorDB + create relationships
 *   3. Generate Voyage AI embedding and store on FalkorDB node
 *
 * Callers provide the records and three mapping functions:
 *   toMongoDoc        — full canonical document for MongoDB
 *   toGraphNode       — thin props for the FalkorDB node (omit heavy fields)
 *   toEmbeddingText   — text to embed (omit if entity has no vector index)
 *
 * FalkorDB relationships are built by category-specific functions passed in
 * as `buildCypher` — an array of { cypher, params } to run after node upsert.
 */

import { schemaByCollection } from '../db/schema.js';
import { graphWrite } from '../db/graph.js';
import { generateEmbeddingsBatch } from '../embeddings.js';

type AnyRecord = Record<string, any>;

export interface CypherOp {
  cypher: string;
  params?: AnyRecord;
}

export interface IngestOptions<T> {
  tenantId: string;
  /** Must match an EntitySchema.mongoCollection — drives graphLabel lookup */
  collection: string;
  records: T[];
  /** Full document to upsert into MongoDB */
  toMongoDoc: (r: T) => AnyRecord;
  /** Thin props for the FalkorDB node. Return null to skip graph write for this record. */
  toGraphNode: (r: T) => AnyRecord | null;
  /** Text to embed. Omit if entity has no vectorEmbedding in schema. */
  toEmbeddingText?: (r: T) => string;
  /** Additional Cypher ops (relationships) to run after node upsert */
  buildCypher?: (r: T) => CypherOp[];
}

export async function ingestBatch<T>(
  mongoCol: { bulkWrite: Function },
  opts: IngestOptions<T>,
): Promise<{ written: number; embedded: number }> {
  const { tenantId, collection, records, toMongoDoc, toGraphNode, toEmbeddingText, buildCypher } = opts;

  if (records.length === 0) return { written: 0, embedded: 0 };

  const entity = schemaByCollection(collection);
  if (!entity) throw new Error(`No schema found for collection: ${collection}`);

  // ── 1. MongoDB bulk upsert ────────────────────────────────────────────────
  const mongoBulk = records.map(r => {
    const doc = toMongoDoc(r);
    return {
      updateOne: {
        filter: { [entity.mongoKey]: doc[entity.mongoKey] },
        update: { $set: doc },
        upsert: true,
      },
    };
  });
  await mongoCol.bulkWrite(mongoBulk, { ordered: false });

  // ── 2. Generate embeddings (batch) ────────────────────────────────────────
  let embeddings: number[][] = [];
  if (toEmbeddingText && entity.vectorEmbedding) {
    const texts = records.map(toEmbeddingText);
    embeddings = await generateEmbeddingsBatch(texts);
  }

  // ── 3. FalkorDB: upsert nodes + set embeddings + relationships ─────────────
  const graphLabel = entity.graphLabel;
  const graphKey   = entity.graphKey;

  // Build rows for UNWIND upsert
  // Strip undefined/null values — FalkorDB param serialiser throws on undefined
  function cleanProps(obj: AnyRecord): AnyRecord {
    const out: AnyRecord = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) continue;
      out[k] = v;
    }
    return out;
  }

  const nodeRows: AnyRecord[] = [];
  for (let i = 0; i < records.length; i++) {
    const props = toGraphNode(records[i]);
    if (!props) continue;
    if (embeddings[i]) props.embedding = embeddings[i];
    nodeRows.push(cleanProps(props));
  }

  if (nodeRows.length > 0) {
    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (n:${graphLabel} {${graphKey}: r.${graphKey}})
       SET n += r`,
      { rows: nodeRows },
    );
  }

  // ── 4. Relationships ──────────────────────────────────────────────────────
  if (buildCypher) {
    for (const r of records) {
      const ops = buildCypher(r);
      for (const op of ops) {
        await graphWrite(tenantId, op.cypher, op.params).catch((err: Error) => {
          console.warn(`[ingest] Relationship cypher failed (non-fatal): ${err.message}`);
        });
      }
    }
  }

  return { written: records.length, embedded: embeddings.length };
}
