/**
 * repair_blocks node — narrow-context retry.
 *
 * When validate_plan returns errors, this node re-prompts the model
 * with ONLY:
 *   • the failing blocks
 *   • the rules they violated
 *   • the remaining free-slot inventory after the passing blocks are
 *     subtracted
 *
 * It does NOT re-run signal-gathering or objective-selection — those
 * passed once and stay. Repair is cheap (one LLM call, narrow context)
 * vs the alternative of regenerating the whole plan.
 *
 * Bounded: REPAIR_MAX_ATTEMPTS retries per plan. If still failing, the
 * graph surfaces the errors honestly and refuses to write a broken
 * plan.
 */

import Anthropic from '@anthropic-ai/sdk';
import {
  ALL_KINDS,
  KIND_DURATION_BANDS,
  makeShapeToolSchema,
  deriveEndISO,
  type BlockKind,
  type ShapedBlockToolInput,
} from '../kinds.js';
import type { ShapedBlock } from './shape-blocks.js';
import type { CapacityByDay } from './budget-capacity.js';
import type { ValidationError } from './validate-plan.js';

const PLANNER_MODEL = 'claude-opus-4-7';
export const REPAIR_MAX_ATTEMPTS = 2;

export interface RepairInput {
  failingBlocks:  ShapedBlock[];
  passingBlocks:  ShapedBlock[];
  errors:         ValidationError[];
  capacity:       CapacityByDay[];
  weekStartISO:   string;
  weekEndISO:     string;
}

export async function repairBlocks(input: RepairInput): Promise<ShapedBlock[]> {
  if (input.failingBlocks.length === 0) return [];
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('repair_blocks: ANTHROPIC_API_KEY required');
  const client = new Anthropic({ apiKey });

  // Re-issue the shape tools for whatever kinds appear in the failing
  // set. Same per-kind schemas — same structural guarantees.
  const failingKinds = new Set(input.failingBlocks.map(b => b.kind));
  const tools = ALL_KINDS
    .filter(k => failingKinds.has(k))
    .map(k => makeShapeToolSchema(k));

  const resp = await client.messages.create({
    model: PLANNER_MODEL,
    max_tokens: 4096,
    system: REPAIR_SYSTEM_PROMPT,
    tools: tools as unknown as Anthropic.Tool[],
    tool_choice: { type: 'any' },
    messages: [{ role: 'user', content: buildRepairMessage(input) }],
  });

  const out: ShapedBlock[] = [];
  let n = 0;
  for (const c of resp.content) {
    if (c.type !== 'tool_use') continue;
    const raw = c.input as ShapedBlockToolInput;
    if (!ALL_KINDS.includes(raw.kind)) continue;
    const band = KIND_DURATION_BANDS[raw.kind];
    if (raw.durationMinutes < band.minMinutes || raw.durationMinutes > band.maxMinutes) continue;
    const endISO = deriveEndISO(raw.startISO, raw.durationMinutes);
    n += 1;
    out.push({
      blockId:     `blk_repair_${raw.kind}_${n}`,
      objectiveId: raw.objectiveId,
      kind:        raw.kind,
      title:       raw.title,
      startISO:    raw.startISO,
      endISO,
      durationMin: raw.durationMinutes,
      description: raw.description,
      dependsOn:   raw.dependsOn ?? [],
      rationale:   raw.rationale,
    });
  }
  return out;
}

const REPAIR_SYSTEM_PROMPT = `You are fixing the small subset of blocks in a week plan that failed validation. Every other block in the plan passed and is kept as-is.

Repair rules:
  • Fix EVERY error you receive. Don't re-emit blocks that already passed.
  • You may emit FEWER blocks than failed if a block has to be dropped (e.g., no legal slot remains). The platform will note the drop.
  • Same per-kind tool schemas apply — duration enum, startISO inside a free slot, no endISO.
  • If an "infeasible_chain" error appears, you must REMOVE a dependsOn edge somewhere to shorten the chain.
  • If an "overlap_real" error appears, MOVE the block to a different free slot — do not assume the conflict will disappear.

Emit one shape_<kind>_block tool call per replacement block.`;

function buildRepairMessage(input: RepairInput): string {
  const lines: string[] = [];
  lines.push(`Target week: ${input.weekStartISO} → ${input.weekEndISO}`);
  lines.push('');
  lines.push(`BLOCKS THAT PASSED (do NOT re-emit, kept as-is):`);
  for (const b of input.passingBlocks) {
    lines.push(`  • [${b.blockId}] ${b.kind} "${b.title}" ${b.startISO} → ${b.endISO}`);
  }
  lines.push('');
  lines.push(`BLOCKS THAT FAILED (re-emit corrected versions):`);
  for (const b of input.failingBlocks) {
    lines.push(`  • [${b.blockId}] ${b.kind} "${b.title}" ${b.startISO} → ${b.endISO} obj=${b.objectiveId}`);
  }
  lines.push('');
  lines.push(`VALIDATION ERRORS (each block ID maps to one or more):`);
  for (const e of input.errors) {
    lines.push(`  • [${e.code}]${e.blockId ? ` block=${e.blockId}` : ''}: ${e.message}`);
  }
  lines.push('');
  lines.push(`AVAILABLE FREE SLOTS REMAINING (after the passing blocks are kept):`);
  for (const day of input.capacity) {
    if (day.slots.length === 0) {
      lines.push(`  ${day.date}: (no free slots)`);
      continue;
    }
    lines.push(`  ${day.date}:`);
    for (const s of day.slots) {
      lines.push(`    • ${s.startISO} → ${s.endISO} (${s.durationMin} min)`);
    }
  }
  lines.push('');
  lines.push(`Re-emit ONLY the failed blocks, corrected. Same objectiveId per block.`);
  return lines.join('\n');
}
