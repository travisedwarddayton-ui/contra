/**
 * select_objectives node — narrow LLM call that produces ONLY the top
 * 3–5 ranked outcomes the user is trying to ship this week.
 *
 * This is the first decomposition pass. The monolithic v1 prompt asked
 * the model to do objective selection, time placement, dependency
 * inference, and rationale-writing in a single tool call — the
 * cognitive overload is what produced the multi-day banners. Here we
 * ask only for ranked outcomes with citations; placement happens in
 * later nodes after objectives are kinded and capacity is computed.
 *
 * Tool: `select_objectives`. Forced tool-use, claude-opus-4-7. The
 * prompt enumerates the validity rules in language the model has to
 * obey to even produce a valid tool call.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { GatheredSignal } from './gather-signals.js';

const PLANNER_MODEL = 'claude-opus-4-7';

export interface ProposedObjective {
  objectiveId:    string;      // temp id, e.g. "obj_1"
  title:          string;
  source:         'commitment' | 'action_item' | 'holded_invoice' | 'recurring' | 'manual';
  sourceRefs:     string[];
  deadlineISO:    string | null;
  estimatedHours: number;
  importance:     number;      // 1..5
  rationale:      string;
}

const SELECT_SYSTEM_PROMPT = `You are a chief of staff. Your single job in this turn is to identify the 3–5 outcomes the user MUST ship this week, ranked by importance × urgency.

You are NOT placing anything on the calendar. You are NOT estimating durations to the minute. You are answering: "what 3–5 things, when shipped, would make this week count?"

Hard rules:
  1. Every objective MUST cite at least one source signal — commitmentId, actionId, transactionId — UNLESS source='recurring' or source='manual'.
  2. Do NOT fabricate objectives. If the inputs don't justify 5, return 3 or 4.
  3. estimatedHours is a rough total ("about 2h" / "about 6h"). Not a calendar block size.
  4. importance is 1..5. Use the full range; not everything is a 5.
  5. rationale is one sentence: why this is on the list THIS week (deadline pressure, blocking other work, customer commitment, etc.).
  6. Output via the select_objectives tool. The platform validates references.`;

function buildUserMessage(signals: GatheredSignal): string {
  const lines: string[] = [];
  lines.push(`OPEN COMMITMENTS (${signals.commitments.length}):`);
  for (const c of signals.commitments.slice(0, 30)) {
    const due = c.dueAt ? ` (due ${c.dueAt.toISOString().slice(0, 10)})` : '';
    lines.push(`  • [${c.commitmentId}] ${c.direction === 'outbound' ? 'I promised' : 'They promised'}: ${c.text}${due}`);
  }
  if (signals.commitments.length > 30) lines.push(`  …and ${signals.commitments.length - 30} more`);
  lines.push('');
  lines.push(`OPEN ACTION ITEMS (${signals.actionItems.length}):`);
  for (const a of signals.actionItems.slice(0, 30)) {
    const due = a.dueAt ? ` (due ${a.dueAt.toISOString().slice(0, 10)})` : '';
    lines.push(`  • [${a.actionId}] (${a.ownedByMe ? 'MINE' : 'theirs'}) ${a.text}${due}`);
  }
  if (signals.actionItems.length > 30) lines.push(`  …and ${signals.actionItems.length - 30} more`);
  lines.push('');
  lines.push(`INVOICES WITH DUE DATES IN WINDOW (${signals.invoices.length}):`);
  for (const inv of signals.invoices.slice(0, 20)) {
    lines.push(`  • [${inv.transactionId}] ${inv.reference ?? '(no ref)'} — ${inv.partyName ?? 'unknown'} — ${inv.amount.toFixed(2)} — due ${inv.dueDate?.toISOString().slice(0, 10)}`);
  }
  lines.push('');
  if (signals.recurringPatterns.length > 0) {
    lines.push(`RECURRING PATTERNS (≥ 3× in last 28d):`);
    for (const r of signals.recurringPatterns) lines.push(`  • ${r.weekdayHour} — ${r.pattern}`);
    lines.push('');
  }
  lines.push(`Return select_objectives with the top 3–5 outcomes for the week.`);
  return lines.join('\n');
}

const SELECT_TOOL_SCHEMA = {
  name: 'select_objectives',
  description: 'Emit the 3–5 ranked outcomes the user is trying to ship this week.',
  input_schema: {
    type: 'object',
    properties: {
      objectives: {
        type: 'array',
        minItems: 3,
        maxItems: 5,
        items: {
          type: 'object',
          properties: {
            objectiveId:    { type: 'string', description: 'Temp id you assign (e.g. "obj_1").' },
            title:          { type: 'string' },
            source:         { type: 'string', enum: ['commitment', 'action_item', 'holded_invoice', 'recurring', 'manual'] },
            sourceRefs:     { type: 'array', items: { type: 'string' } },
            deadlineISO:    { type: 'string', description: 'ISO date if a hard deadline exists; else null.' },
            estimatedHours: { type: 'number' },
            importance:     { type: 'integer', minimum: 1, maximum: 5 },
            rationale:      { type: 'string' },
          },
          required: ['objectiveId', 'title', 'source', 'sourceRefs', 'estimatedHours', 'importance', 'rationale'],
        },
      },
      signalsDropped: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind:    { type: 'string', enum: ['commitment', 'action_item', 'holded_invoice', 'recurring'] },
            refId:   { type: 'string' },
            summary: { type: 'string' },
            reason:  { type: 'string' },
          },
          required: ['kind', 'refId', 'summary', 'reason'],
        },
      },
    },
    required: ['objectives', 'signalsDropped'],
  },
};

export interface SelectObjectivesOutput {
  objectives:     ProposedObjective[];
  signalsDropped: Array<{ kind: 'commitment' | 'action_item' | 'holded_invoice' | 'recurring'; refId: string; summary: string; reason: string }>;
}

export async function selectObjectives(signals: GatheredSignal): Promise<SelectObjectivesOutput> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('select_objectives: ANTHROPIC_API_KEY required');
  const client = new Anthropic({ apiKey });

  const resp = await client.messages.create({
    model: PLANNER_MODEL,
    max_tokens: 4096,
    system: SELECT_SYSTEM_PROMPT,
    tool_choice: { type: 'tool', name: 'select_objectives' },
    // The Anthropic SDK's Tool type pins input_schema.type to the
    // literal "object"; our schema is structurally identical but TS
    // widens `type: 'object'` to `string` when read from a const.
    // Cast is safe — the Anthropic API validates the wire payload.
    tools: [SELECT_TOOL_SCHEMA] as unknown as Anthropic.Tool[],
    messages: [{ role: 'user', content: buildUserMessage(signals) }],
  });

  const block = resp.content.find((b) => b.type === 'tool_use');
  if (!block || block.type !== 'tool_use') {
    throw new Error(`select_objectives: model did not call the tool (stop_reason=${resp.stop_reason})`);
  }
  return block.input as SelectObjectivesOutput;
}
