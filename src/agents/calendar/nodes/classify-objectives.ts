/**
 * classify_objectives node — commits each objective to a BlockKind.
 *
 * This is the structural fix for the multi-day banner bug. Before the
 * model is allowed to propose [startISO, endISO] for anything, it must
 * answer: "what kind of work is this?" Each kind has a bounded duration
 * band enforced at the JSON-schema level in the next node, so a phone
 * call cannot be emitted as a multi-day span — the API itself rejects
 * the malformed tool call.
 *
 * Tool: `classify_objectives`. Forced tool-use, claude-opus-4-7. The
 * input is the list of selected objectives plus the kind enum; the
 * output is `{objectiveId, kind}` for each.
 */

import Anthropic from '@anthropic-ai/sdk';
import { ALL_KINDS, KIND_DESCRIPTIONS } from '../kinds.js';
import type { BlockKind } from '../kinds.js';
import type { ProposedObjective } from './select-objectives.js';

const PLANNER_MODEL = 'claude-opus-4-7';

export interface ObjectiveKind {
  objectiveId: string;
  kind:        BlockKind;
  /** How many discrete blocks of this kind the planner should emit for
   *  this objective. A 6h focus objective is typically 3× 120-min focus
   *  blocks; a phone call is 1× 30-min call. The shape pass uses this
   *  to know how many tool calls to issue. */
  blockCount:  number;
}

function buildSystemPrompt(): string {
  const kindLines = ALL_KINDS.map(k => `  • ${k} — ${KIND_DESCRIPTIONS[k]}`).join('\n');
  return `You are a chief of staff classifying objectives by the kind of work they require.

Each objective has been selected as a top-3-to-5 outcome for the week. Your job: pick exactly ONE kind per objective from this list:

${kindLines}

You also estimate how many blocks of that kind the work will need (blockCount):
  • A 30-min phone call = 1× call block
  • A 2h deep-work objective = 1× focus block (since focus tops out at 180 min)
  • A 6h deep-work objective = 3× focus blocks (chained day to day)
  • A weekly review = 1× admin block per occurrence
  • A meeting with a counterparty = 1× meeting block

Hard rules:
  1. NEVER pick a kind whose max duration cannot fit the work. If the work needs > 180 min total, split into multiple focus blocks (blockCount ≥ 2).
  2. If an objective is fundamentally a discrete event (a specific call, a specific meeting), use call or meeting — NOT focus. A phone call is not deep work.
  3. blockCount is an integer ≥ 1 and ≤ 6.
  4. Output via the classify_objectives tool.`;
}

function buildUserMessage(objectives: ProposedObjective[]): string {
  const lines: string[] = ['Objectives to classify:'];
  for (const o of objectives) {
    const deadline = o.deadlineISO ? ` (deadline ${o.deadlineISO.slice(0, 10)})` : '';
    lines.push(`  • [${o.objectiveId}] (~${o.estimatedHours}h, importance ${o.importance})${deadline} ${o.title}`);
    lines.push(`        rationale: ${o.rationale}`);
  }
  lines.push('');
  lines.push('Return classify_objectives with one {objectiveId, kind, blockCount} entry per objective.');
  return lines.join('\n');
}

const CLASSIFY_TOOL_SCHEMA = {
  name: 'classify_objectives',
  description: 'Assign a BlockKind and blockCount to each objective.',
  input_schema: {
    type: 'object',
    properties: {
      classifications: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            objectiveId: { type: 'string' },
            kind:        { type: 'string', enum: [...ALL_KINDS] },
            blockCount:  { type: 'integer', minimum: 1, maximum: 6 },
          },
          required: ['objectiveId', 'kind', 'blockCount'],
        },
      },
    },
    required: ['classifications'],
  },
};

export async function classifyObjectives(objectives: ProposedObjective[]): Promise<ObjectiveKind[]> {
  if (objectives.length === 0) return [];
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('classify_objectives: ANTHROPIC_API_KEY required');
  const client = new Anthropic({ apiKey });

  const resp = await client.messages.create({
    model: PLANNER_MODEL,
    max_tokens: 2048,
    system: buildSystemPrompt(),
    tool_choice: { type: 'tool', name: 'classify_objectives' },
    tools: [CLASSIFY_TOOL_SCHEMA] as unknown as Anthropic.Tool[],
    messages: [{ role: 'user', content: buildUserMessage(objectives) }],
  });

  const block = resp.content.find((b) => b.type === 'tool_use');
  if (!block || block.type !== 'tool_use') {
    throw new Error(`classify_objectives: model did not call the tool (stop_reason=${resp.stop_reason})`);
  }
  const out = (block.input as { classifications: ObjectiveKind[] }).classifications ?? [];

  // Defense-in-depth: every objective must come back classified. If the
  // model dropped one (rare), assign 'focus' with blockCount 1 as a
  // safe default — focus is the broadest kind.
  const seen = new Set(out.map(c => c.objectiveId));
  for (const o of objectives) {
    if (!seen.has(o.objectiveId)) {
      out.push({ objectiveId: o.objectiveId, kind: 'focus', blockCount: 1 });
    }
  }
  return out;
}
