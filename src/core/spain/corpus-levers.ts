/**
 * Spain-tax corpus lever reader.
 *
 * The optimise engine returns ranked levers by `lever_id` (= the corpus
 * :Lever `canonical_id`) but without the human name / legal basis. This reads
 * those straight from the spain-tax corpus graph (separate FalkorDB, :6390) so
 * the health-check report can show each lever's name + description (which cites
 * the doctrine inline) instead of a technical id.
 *
 * Read-only. Fails soft — if the corpus is unreachable the report still renders
 * with the raw lever_ids.
 */

import { createClient, Graph } from 'falkordb';

let _graph: any = null;
async function corpusGraph(): Promise<any> {
  if (_graph) return _graph;
  const client = createClient({
    socket: {
      host: process.env.SPAIN_TAX_CORPUS_HOST || 'localhost',
      port: parseInt(process.env.SPAIN_TAX_CORPUS_PORT || '6390', 10),
    },
  });
  client.on('error', () => { /* fail soft */ });
  await client.connect();
  _graph = new Graph(client as any, process.env.SPAIN_TAX_CORPUS_GRAPH || 'spain_tax_corpus');
  return _graph;
}

export interface LeverDetail { name?: string; description?: string; risk?: string }

export async function enrichLevers(leverIds: string[]): Promise<Record<string, LeverDetail>> {
  const ids = [...new Set(leverIds.filter(Boolean))];
  if (!ids.length) return {};
  try {
    const graph = await corpusGraph();
    const res: any = await graph.query(
      'MATCH (l:Lever) WHERE l.canonical_id IN $ids ' +
      'RETURN l.canonical_id AS id, l.name AS name, l.description_md AS description, l.risk AS risk',
      { params: { ids } },
    );
    const rows = res?.data ?? [];
    const out: Record<string, LeverDetail> = {};
    for (const r of rows) out[r.id] = { name: r.name ?? undefined, description: r.description ?? undefined, risk: r.risk ?? undefined };
    return out;
  } catch (e: any) {
    console.warn('[corpus-levers] enrich failed:', e?.message ?? e);
    return {};
  }
}
