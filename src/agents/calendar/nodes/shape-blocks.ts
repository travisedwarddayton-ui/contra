/**
 * shape_blocks node — fan out per-kind shapers in parallel.
 *
 * Given the (objective, kind, blockCount) triples from classify and the
 * per-day free slots from budget_capacity, this node issues one LLM
 * call per kind cluster (objectives of the same kind share a prompt) to
 * produce the concrete [startISO, durationMinutes] for each block.
 *
 * Why per-kind clusters instead of one call per objective? Cost. The
 * call subgraph's prompt is identical regardless of which call we're
 * shaping; clustering by kind lets one LLM call handle every call,
 * every meeting, etc. We still fan out across kinds in parallel.
 *
 * The structural fix to the multi-day banner bug lives in the tool
 * schema returned by `makeShapeToolSchema(kind)`:
 *   • `kind` is a literal constant — model can't lie about it
 *   • `durationMinutes` is a discrete enum (15-min increments inside
 *     the kind's band) — API rejects out-of-band values
 *   • No `endISO` — the platform derives it from start + duration, so
 *     end can never drift onto a different day by accident
 */

import Anthropic from '@anthropic-ai/sdk';
import {
  ALL_KINDS,
  KIND_DESCRIPTIONS,
  KIND_DURATION_BANDS,
  makeShapeToolSchema,
  deriveEndISO,
  type BlockKind,
  type ShapedBlockToolInput,
} from '../kinds.js';
import type { ProposedObjective } from './select-objectives.js';
import type { ObjectiveKind } from './classify-objectives.js';
import type { CapacityByDay } from './budget-capacity.js';

const PLANNER_MODEL = 'claude-opus-4-7';

export interface ShapedBlock {
  blockId:        string;       // temp id "blk_<kind>_<n>"
  objectiveId:    string;       // temp id from classify
  kind:           BlockKind;
  title:          string;
  startISO:       string;
  endISO:         string;       // derived = start + durationMinutes
  durationMin:    number;
  description:    string;
  dependsOn:      string[];
  rationale:      string;
}

export interface ShapeBlocksInput {
  objectives:   ProposedObjective[];
  kinds:        ObjectiveKind[];
  capacity:     CapacityByDay[];
  weekStartISO: string;
  weekEndISO:   string;
}

export async function shapeBlocks(input: ShapeBlocksInput): Promise<ShapedBlock[]> {
  // Cluster objectives by kind so we issue one LLM call per kind.
  const byKind = new Map<BlockKind, Array<{ obj: ProposedObjective; cls: ObjectiveKind }>>();
  for (const cls of input.kinds) {
    const obj = input.objectives.find(o => o.objectiveId === cls.objectiveId);
    if (!obj) continue;
    const arr = byKind.get(cls.kind) ?? [];
    arr.push({ obj, cls });
    byKind.set(cls.kind, arr);
  }

  // Parallel fan-out across kinds.
  const tasks = Array.from(byKind.entries()).map(async ([kind, cluster]) => {
    return shapeForKind({
      kind,
      cluster,
      capacity:     input.capacity,
      weekStartISO: input.weekStartISO,
      weekEndISO:   input.weekEndISO,
    });
  });
  const results = await Promise.all(tasks);
  // Flatten and stamp stable temp blockIds.
  const out: ShapedBlock[] = [];
  for (const arr of results) {
    for (const b of arr) {
      out.push({ ...b, blockId: `blk_${b.kind}_${out.length + 1}` });
    }
  }
  return out;
}

interface ShapeForKindInput {
  kind:         BlockKind;
  cluster:      Array<{ obj: ProposedObjective; cls: ObjectiveKind }>;
  capacity:     CapacityByDay[];
  weekStartISO: string;
  weekEndISO:   string;
}

async function shapeForKind(input: ShapeForKindInput): Promise<Omit<ShapedBlock, 'blockId'>[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error(`shape_${input.kind}: ANTHROPIC_API_KEY required`);
  const client = new Anthropic({ apiKey });

  const schema = makeShapeToolSchema(input.kind);
  const band   = KIND_DURATION_BANDS[input.kind];
  const system = buildKindSystemPrompt(input.kind);
  const user   = buildKindUserMessage(input);

  const resp = await client.messages.create({
    model: PLANNER_MODEL,
    max_tokens: 4096,
    system,
    tools: [schema] as unknown as Anthropic.Tool[],
    // Allow the model to emit multiple tool calls in one turn — one per
    // block. tool_choice 'any' forces at least one tool call.
    tool_choice: { type: 'any' },
    messages: [{ role: 'user', content: user }],
  });

  const out: Omit<ShapedBlock, 'blockId'>[] = [];
  for (const blockOut of resp.content) {
    if (blockOut.type !== 'tool_use') continue;
    const raw = blockOut.input as ShapedBlockToolInput;
    if (raw.kind !== input.kind) continue;  // schema enforces, defense-in-depth
    if (raw.durationMinutes < band.minMinutes || raw.durationMinutes > band.maxMinutes) continue;
    const endISO = deriveEndISO(raw.startISO, raw.durationMinutes);
    out.push({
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

function buildKindSystemPrompt(kind: BlockKind): string {
  const band = KIND_DURATION_BANDS[kind];
  return `You are placing ${kind} blocks on the user's calendar.

${KIND_DESCRIPTIONS[kind]}

Hard rules built into the tool schema (the API will reject violations — write valid output the first time):
  • duration MUST be one of {${band.minMinutes}, ${band.minMinutes + 15}, …, ${band.maxMinutes}} minutes (15-minute increments).
  • You do NOT supply endISO. The platform computes end = start + duration. This means start and end are guaranteed to fall on the SAME local day.
  • startISO MUST be inside one of the supplied free slots — never inside a blocked interval.

Behavioural rules:
  • Pick the smallest legal duration that gets the work done. A ${kind} that fits in ${band.minMinutes} minutes should be ${band.minMinutes} minutes.
  • Place blocks earlier in the week if the objective has a deadline; latest legal slot otherwise.
  • If the cluster has multiple blocks for the same objective (blockCount > 1), space them across DIFFERENT days when possible — chained focus blocks on the same day defeat the purpose.
  • rationale (≥ 20 chars): WHY this day + WHY this time + WHY this length.

Emit one ${schemaName(kind)} tool call per block you want on the calendar.`;
}

function schemaName(kind: BlockKind): string {
  return `shape_${kind}_block`;
}

function buildKindUserMessage(input: ShapeForKindInput): string {
  const lines: string[] = [];
  lines.push(`Target week: ${input.weekStartISO} → ${input.weekEndISO}`);
  lines.push('');
  lines.push(`Objectives needing ${input.kind} blocks:`);
  for (const { obj, cls } of input.cluster) {
    const deadline = obj.deadlineISO ? ` (deadline ${obj.deadlineISO.slice(0, 10)})` : '';
    lines.push(`  • [${obj.objectiveId}] importance=${obj.importance} blockCount=${cls.blockCount}${deadline}`);
    lines.push(`      title: ${obj.title}`);
    lines.push(`      rationale: ${obj.rationale}`);
  }
  lines.push('');
  lines.push('AVAILABLE FREE SLOTS per day (use ONLY these):');
  for (const day of input.capacity) {
    if (day.slots.length === 0) {
      lines.push(`  ${day.date}: (no free slots)`);
      continue;
    }
    lines.push(`  ${day.date} (total ${day.totalFreeMin} min free):`);
    for (const s of day.slots) {
      lines.push(`    • ${s.startISO} → ${s.endISO} (${s.durationMin} min)`);
    }
  }
  lines.push('');
  lines.push(`Emit one ${schemaName(input.kind)} tool call per block. Total blocks across this cluster should equal Σ blockCount.`);
  return lines.join('\n');
}
