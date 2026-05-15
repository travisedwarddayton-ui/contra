/**
 * join_blocks node — merge all per-kind shaped blocks into one DAG.
 *
 * Pure function. Two responsibilities:
 *
 *   1. Stamp stable temp ids and derive the `unblocks[]` inverse from
 *      `dependsOn[]`. This is the canonical source for "what does this
 *      block unblock?" — the LLM never supplies it directly so it can
 *      never lie about it.
 *
 *   2. Topologically sort the blocks so the validator and the apply
 *      layer iterate in dependency-respecting order. Cycle detection is
 *      done here too; cycles are returned in errors[] for the validate
 *      node to surface.
 */

import type { ShapedBlock } from './shape-blocks.js';

export interface JoinedBlocks {
  blocks:      Array<ShapedBlock & { unblocks: string[] }>;
  /** Topologically sorted blockIds (where shaped.dependsOn is empty
   *  the block appears in the earliest generation). Empty if a cycle
   *  was detected. */
  topoOrder:   string[];
  /** Parallel waves — generation[i] is the set of blockIds with no
   *  outstanding dependencies on generation < i. Used by the
   *  feasibility check ("does this plan fit in 5 workdays?"). */
  generations: string[][];
  cycleDetected: boolean;
}

export function joinBlocks(input: { shaped: ShapedBlock[] }): JoinedBlocks {
  const blocks = input.shaped.map(b => ({ ...b, unblocks: [] as string[] }));
  const idSet  = new Set(blocks.map(b => b.blockId));

  // Drop dangling dependsOn references (LLM occasionally cites a block
  // that didn't get emitted). Better to drop than to crash later.
  for (const b of blocks) {
    b.dependsOn = (b.dependsOn ?? []).filter(d => idSet.has(d));
  }

  // Derive unblocks[] inverse.
  for (const b of blocks) {
    for (const d of b.dependsOn) {
      const parent = blocks.find(x => x.blockId === d);
      if (parent && !parent.unblocks.includes(b.blockId)) parent.unblocks.push(b.blockId);
    }
  }

  // Kahn's algorithm — topo sort + cycle detection in one pass.
  const inDegree = new Map<string, number>();
  for (const b of blocks) inDegree.set(b.blockId, b.dependsOn.length);
  const queue: string[] = [];
  for (const [id, deg] of inDegree) if (deg === 0) queue.push(id);

  const topoOrder: string[] = [];
  const generations: string[][] = [];
  let cursor = 0;
  while (cursor < queue.length) {
    const generationStart = cursor;
    const generationEnd   = queue.length;
    const thisGen: string[] = [];
    for (let i = generationStart; i < generationEnd; i++) {
      const id = queue[i];
      topoOrder.push(id);
      thisGen.push(id);
      const block = blocks.find(b => b.blockId === id);
      if (!block) continue;
      for (const u of block.unblocks) {
        const deg = (inDegree.get(u) ?? 0) - 1;
        inDegree.set(u, deg);
        if (deg === 0) queue.push(u);
      }
    }
    if (thisGen.length === 0) break;
    generations.push(thisGen);
    cursor = generationEnd;
  }

  const cycleDetected = topoOrder.length !== blocks.length;
  return { blocks, topoOrder, generations, cycleDetected };
}
