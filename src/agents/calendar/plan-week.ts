/**
 * Calendar DAG planner.
 *
 * Travis 2026-05-12 directive: "the AI is not engineering my calendar,
 * rather it's just adding more and more stuff without any logic".
 *
 * This module produces an explicit WeekPlan DAG before any calendar
 * write. Two phases:
 *
 *   1. GATHER  — pull every concrete signal for the target week:
 *                • open commitments + action items (email DAG α)
 *                • holded invoices with due dates in the window
 *                • existing real calendar events (the schedule's fixed points)
 *                • recurring patterns from prior 28d (rhythm signal)
 *
 *   2. PROPOSE — one claude-opus-4-7 call with forced tool-use schema
 *                `propose_week_plan`. The LLM sees the signals + the
 *                existing schedule + an explicit list of validation
 *                rules. It returns objectives + blocks + dependencies
 *                + a per-plan rationale.
 *
 *   3. VALIDATE — programmatic checks (NOT prompt-based):
 *                • no cycles in dependencies
 *                • dependsOn order respected (A.end ≤ B.start when B depends on A)
 *                • every block ∈ working hours
 *                • no block overlaps with an EXISTING real meeting
 *                • every block has rationale of meaningful length
 *                • objectives + blocks reference legitimate IDs
 *                • blocks ≤ WEEK_PLAN_MAX_BLOCKS
 *                Reject + retry once if validation fails.
 *
 * The output is a CanonicalWeekPlan with stable IDs (ULID-style). The
 * apply layer (separate module) then writes one Google Calendar event
 * per block, embedding planId+blockId in the description for trace.
 *
 * Why Opus 4.7 here (not Haiku like α): this is the hardest reasoning
 * task in the platform — multi-constraint scheduling with dependency
 * order. Cost is low (one call per rebuild, ~$0.05). Quality matters
 * more than latency.
 */

import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { getTenantDb } from '../../core/db/mongo.js';
import type { TenantId } from '../../core/types/branded.js';
import {
  type CanonicalWeekPlan,
  type CanonicalWeekObjective,
  type CanonicalWeekBlock,
  type ProposedWeekPlan,
  type WeekPlanDependency,
  WEEK_PLAN_MAX_BLOCKS,
  WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS,
  WEEK_PLAN_DEFAULT_WORKDAY_START_HOUR,
  WEEK_PLAN_DEFAULT_WORKDAY_END_HOUR,
  isAgentAuthored,
} from '../../core/canonical/week-plan.js';

const PLANNER_MODEL = 'claude-opus-4-7';

// ───────────────────────────────────────────────────────────────────────────
// Signal gathering
// ───────────────────────────────────────────────────────────────────────────

interface GatheredSignals {
  commitments: Array<{ commitmentId: string; text: string; direction: 'outbound'|'inbound'; dueAt: Date | null; sourceMessageId: string }>;
  actionItems: Array<{ actionId: string; text: string; ownedByMe: boolean; dueAt: Date | null; sourceMessageId: string }>;
  invoices:    Array<{ transactionId: string; description: string | null; reference: string | null; amount: number; dueDate: Date | null; partyName: string | null }>;
  /** Every event in the target week, partitioned by ownership.
   *  agentOwned can be kept (include in target) or dropped (omit
   *  from target — the reconciler will delete). userOwned cannot
   *  be touched and constrains overlap. */
  existingEvents: Array<{ eventId: string; title: string; startISO: string; endISO: string; isAgentOwned: boolean }>;
  recurringPatterns: Array<{ pattern: string; weekdayHour: string }>;  // e.g. {pattern: "Weekly review", weekdayHour: "Fri 16:00"}
}

/** Gather every signal the planner needs. Pure DB reads. */
async function gatherSignals(args: {
  tenantId:     TenantId;
  weekStartISO: string;
  weekEndISO:   string;
}): Promise<GatheredSignals> {
  const db = await getTenantDb(args.tenantId);
  const weekStart = new Date(args.weekStartISO);
  const weekEnd   = new Date(args.weekEndISO);
  // For history-bearing signals, look back 28d. For deadlines, look
  // anywhere in the week (and 14d after — late items still need a slot).
  const lookbackStart = new Date(weekStart.getTime() - 28 * 86400_000);
  const lookaheadEnd  = new Date(weekEnd.getTime()   + 14 * 86400_000);

  const [commitments, actionItems, invoices, eventsRaw] = await Promise.all([
    db.collection('commitments').find(
      { status: 'open' },
      { projection: { _id: 0, commitmentId: 1, text: 1, direction: 1, dueAt: 1, sourceMessageId: 1 } },
    ).toArray(),
    db.collection('action_items').find(
      { status: 'open' },
      { projection: { _id: 0, actionId: 1, text: 1, ownedByMe: 1, dueAt: 1, sourceMessageId: 1 } },
    ).toArray(),
    db.collection('transactions').find(
      // Invoices come from Holded as type='invoice' or with status='pending'.
      // We pull anything with a future-ish dueDate so the planner can
      // see "pay this Friday" as a signal.
      {
        $or: [
          { type: 'invoice', status: { $ne: 'paid' } },
          { dueDate: { $ne: null, $exists: true } },
        ],
      },
      { projection: { _id: 0, transactionId: 1, description: 1, reference: 1, amount: 1, dueDate: 1, partyName: 1 } },
    ).limit(50).toArray(),
    db.collection('calendar_events').find(
      { startsAt: { $gte: weekStart, $lt: weekEnd } },
      { projection: { _id: 0, eventId: 1, title: 1, description: 1, startsAt: 1, endsAt: 1 } },
    ).sort({ startsAt: 1 }).toArray(),
  ]);

  const existingEvents = eventsRaw.map((e: any) => ({
    eventId:      String(e.eventId),
    title:        String(e.title ?? ''),
    startISO:     (e.startsAt instanceof Date ? e.startsAt : new Date(e.startsAt)).toISOString(),
    endISO:       (e.endsAt   instanceof Date ? e.endsAt   : new Date(e.endsAt)).toISOString(),
    isAgentOwned: isAgentAuthored(e.description ?? ''),
  }));

  // Recurring patterns — look at the last 28d and find titles that
  // recur on the same weekday + hour ≥ 3 times. Cheap heuristic; good
  // enough for "you have a Friday weekly review every week".
  const recurringRaw = await db.collection('calendar_events').find(
    { startsAt: { $gte: lookbackStart, $lt: weekStart } },
    { projection: { _id: 0, title: 1, startsAt: 1 } },
  ).limit(200).toArray();
  const recurrenceTally = new Map<string, number>();
  for (const e of recurringRaw) {
    const start = e.startsAt instanceof Date ? e.startsAt : new Date(e.startsAt);
    const dow   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][start.getUTCDay()];
    const hr    = start.getUTCHours();
    const key   = `${String(e.title ?? '').toLowerCase().trim()}|${dow}|${hr}`;
    recurrenceTally.set(key, (recurrenceTally.get(key) ?? 0) + 1);
  }
  const recurringPatterns: GatheredSignals['recurringPatterns'] = [];
  for (const [key, n] of recurrenceTally) {
    if (n < 3) continue;
    const [title, dow, hrStr] = key.split('|');
    recurringPatterns.push({ pattern: title, weekdayHour: `${dow} ${hrStr.padStart(2, '0')}:00` });
  }

  return {
    commitments: commitments.map((c: any) => ({
      commitmentId:    String(c.commitmentId),
      text:            String(c.text ?? ''),
      direction:       c.direction,
      dueAt:           c.dueAt ? (c.dueAt instanceof Date ? c.dueAt : new Date(c.dueAt)) : null,
      sourceMessageId: String(c.sourceMessageId ?? ''),
    })),
    actionItems: actionItems.map((a: any) => ({
      actionId:        String(a.actionId),
      text:            String(a.text ?? ''),
      ownedByMe:       Boolean(a.ownedByMe),
      dueAt:           a.dueAt ? (a.dueAt instanceof Date ? a.dueAt : new Date(a.dueAt)) : null,
      sourceMessageId: String(a.sourceMessageId ?? ''),
    })),
    invoices: invoices
      .filter((t: any) => {
        if (!t.dueDate) return false;
        const due = t.dueDate instanceof Date ? t.dueDate : new Date(t.dueDate);
        return due >= weekStart && due <= lookaheadEnd;
      })
      .map((t: any) => ({
        transactionId: String(t.transactionId),
        description:   t.description ?? null,
        reference:     t.reference ?? null,
        amount:        Number(t.amount ?? 0),
        dueDate:       t.dueDate instanceof Date ? t.dueDate : new Date(t.dueDate),
        partyName:     t.partyName ?? null,
      })),
    existingEvents,
    recurringPatterns,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// LLM proposal
// ───────────────────────────────────────────────────────────────────────────

const PLAN_SYSTEM_PROMPT = `You are a week-engineering reconciler. Your blocks[] describes the COMPLETE target state of the user's calendar after this plan applies — every event that should exist this week as a result of your engineering.

CRITICAL — what blocks[] means:

After your plan reconciles, the user's calendar will be made to MATCH your blocks[]:
  • Any existing agent-owned event that appears in your blocks[] (same title + same start time, ±5 min) → KEPT
  • Any existing agent-owned event NOT in your blocks[] → DELETED
  • Any block in blocks[] not already on the calendar → CREATED
  • User-owned events (real meetings, invites) → NEVER touched, regardless of whether you include them

So: if you want to keep a previously-scheduled agent-owned block (e.g., a recurring deep-work slot you wrote last week), you MUST include it in blocks[]. If you omit it, it gets deleted.

You DO NOT include user-owned events in blocks[] — those are not yours to schedule. They appear in the input as constraints: your blocks[] must not overlap them.

Inputs you'll receive:
  • Open commitments (source signal for objectives)
  • Open action items (source signal for objectives)
  • Holded invoices with due dates (financial deadlines)
  • Recurring patterns from prior 28 days (rhythm — preserve these by emitting them as blocks if they're still useful)
  • EXISTING CALENDAR EVENTS, each tagged isAgentOwned=true|false:
       - isAgentOwned=true  → you can keep (re-emit identically) or drop (omit from blocks[])
       - isAgentOwned=false → user-owned. NEVER overlap. NEVER include in blocks[].

Output via the propose_week_plan tool:

  objectives — the top 3 to 5 outcomes the user is actually trying to ship this week. Each objective:
    • must point to ≥ 1 source signal (commitmentId / actionId / transactionId) UNLESS source='recurring' or 'manual'
    • has estimated total hours of focused work (estimatedHours)
    • carries importance 1..5 (1=background, 5=must-ship)
    • carries a one-sentence rationale

  blocks — THE TARGET STATE. The complete set of agent-authored events the calendar should contain after apply. Each block:
    • [startISO, endISO] with timezone offset (use the timezone you see on existing events; default Europe/Madrid)
    • title (≤ 80 chars)
    • description (multi-line: line 1 = WHY now, blank, "Source: WeekPlan {planId}/{blockId}" — the platform stamps the planId, you supply the blockId in the description placeholder)
    • dependsOn (array of blockIds — empty if independent)
    • rationale (≥ 20 chars, three parts: WHY this day, WHY this time, WHY this length)
    • DO NOT overlap any user-owned existingEvent
    • DO stay within working hours (default 08:00-19:00)
    • DO respect objective.deadlineISO
    • Total blocks ≤ ${WEEK_PLAN_MAX_BLOCKS}

  dependencies — explicit "block A must finish before block B" edges.

Hard rules:
  1. NEVER fabricate an objective. Every one points back to a signal.
  2. NEVER overlap a user-owned event.
  3. NEVER schedule outside working hours.
  4. EVERY block needs a non-trivial rationale. "Deep work on Monday" is not a rationale.
  5. Drop signals that don't fit (signalsDropped[]) — with reasons. Better to drop 5 honestly than to over-pack.
  6. If the input shows agent-owned events that are LITERAL DUPLICATES (same title, same start time, multiple copies), DO NOT preserve them. Emit at most ONE block with that title+time. The reconciler will delete the duplicates.
  7. **DO NOT add blocks that duplicate the PURPOSE of existing user-owned events.** If a user-owned event already occupies a slot AND its title/description suggests it already serves your intended purpose (e.g., user-owned "Deep work" 09:00-11:00 Wed and you wanted to add "Deep work: Project focus" 09:00-12:00 Wed), DO NOT emit your block — the user is already doing that work in that slot. Either pick a DIFFERENT day (one without an existing similar user-owned block), pick a NON-OVERLAPPING time, or drop the objective with a reason like "Wed already has user-scheduled Deep work — wouldn't add value to overlap." Adding a redundant block is wasted calendar real estate.

Think like a chief of staff who has 1 hour to set the user's week. Your blocks[] IS what the calendar will look like. Quality over quantity — 4 sharp blocks beat 12 generic holds.`;

function buildUserMessage(args: {
  weekStartISO: string;
  weekEndISO:   string;
  signals:      GatheredSignals;
}): string {
  const { weekStartISO, weekEndISO, signals } = args;
  const lines: string[] = [];
  lines.push(`Target week: ${weekStartISO} → ${weekEndISO}`);
  lines.push('');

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
    const own = a.ownedByMe ? 'MINE' : 'theirs';
    lines.push(`  • [${a.actionId}] (${own}) ${a.text}${due}`);
  }
  if (signals.actionItems.length > 30) lines.push(`  …and ${signals.actionItems.length - 30} more`);
  lines.push('');

  lines.push(`INVOICES WITH DUE DATES IN WINDOW (${signals.invoices.length}):`);
  for (const inv of signals.invoices.slice(0, 20)) {
    lines.push(`  • [${inv.transactionId}] ${inv.reference ?? '(no ref)'} — ${inv.partyName ?? 'unknown'} — ${inv.amount.toFixed(2)} — due ${inv.dueDate?.toISOString().slice(0, 10)}`);
  }
  lines.push('');

  const userOwned  = signals.existingEvents.filter(e => !e.isAgentOwned);
  const agentOwned = signals.existingEvents.filter(e =>  e.isAgentOwned);
  lines.push(`USER-OWNED EVENTS (${userOwned.length} — NEVER OVERLAP, NEVER INCLUDE IN blocks[]):`);
  for (const ev of userOwned) {
    lines.push(`  • ${ev.startISO}  →  ${ev.endISO}   "${ev.title}"`);
  }
  lines.push('');
  lines.push(`AGENT-OWNED EVENTS CURRENTLY ON CALENDAR (${agentOwned.length} — keep or drop):`);
  for (const ev of agentOwned) {
    lines.push(`  • ${ev.startISO}  →  ${ev.endISO}   "${ev.title}"`);
  }
  // Surface literal duplicates explicitly so the planner can't miss them.
  const dupKeyCount = new Map<string, number>();
  for (const ev of agentOwned) {
    const key = ev.title.trim().toLowerCase() + '|' + ev.startISO;
    dupKeyCount.set(key, (dupKeyCount.get(key) ?? 0) + 1);
  }
  const dups = Array.from(dupKeyCount.entries()).filter(([, n]) => n > 1);
  if (dups.length > 0) {
    lines.push(`  ⚠ LITERAL DUPLICATES DETECTED (same title + same start, multiple copies):`);
    for (const [key, n] of dups) {
      lines.push(`    × ${n} copies of: ${key}`);
    }
    lines.push(`  When you emit blocks[], include AT MOST ONE block per duplicate — the reconciler will delete the rest.`);
  }
  lines.push('');

  if (signals.recurringPatterns.length > 0) {
    lines.push(`RECURRING PATTERNS (≥ 3× in last 28d — consider preserving):`);
    for (const r of signals.recurringPatterns) {
      lines.push(`  • ${r.weekdayHour} — ${r.pattern}`);
    }
    lines.push('');
  }

  lines.push(`Produce the propose_week_plan tool call. Quality over quantity. Better 4 sharp blocks than 12 generic ones.`);
  return lines.join('\n');
}

async function callLLMForPlan(args: {
  weekStartISO: string;
  weekEndISO:   string;
  signals:      GatheredSignals;
}): Promise<ProposedWeekPlan> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY required for plan-week');
  const client = new Anthropic({ apiKey });

  const resp = await client.messages.create({
    model:       PLANNER_MODEL,
    max_tokens:  8192,
    system:      PLAN_SYSTEM_PROMPT,
    tool_choice: { type: 'tool', name: 'propose_week_plan' },
    tools: [{
      name: 'propose_week_plan',
      description: 'Emit the structured WeekPlan DAG. The platform will validate and apply it.',
      input_schema: {
        type: 'object',
        properties: {
          objectives: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                objectiveId:    { type: 'string', description: 'Temp id you assign (e.g. "obj_1"). Block.objectiveId references this.' },
                title:          { type: 'string' },
                source:         { type: 'string', enum: ['commitment', 'action_item', 'holded_invoice', 'recurring', 'manual'] },
                sourceRefs:     { type: 'array', items: { type: 'string' }, description: 'commitmentIds / actionIds / transactionIds.' },
                deadlineISO:    { type: 'string', description: 'ISO date if a hard deadline exists; else null.' },
                estimatedHours: { type: 'number' },
                importance:     { type: 'integer', minimum: 1, maximum: 5 },
                rationale:      { type: 'string', description: 'One sentence — why this is on the list this week.' },
              },
              required: ['objectiveId', 'title', 'source', 'sourceRefs', 'estimatedHours', 'importance', 'rationale'],
            },
          },
          blocks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                blockId:     { type: 'string', description: 'Temp id you assign (e.g. "blk_1").' },
                objectiveId: { type: 'string', description: 'FK → objectives[].objectiveId (temp id you assigned).' },
                title:       { type: 'string' },
                startISO:    { type: 'string', description: 'ISO 8601 with tz offset.' },
                endISO:      { type: 'string' },
                description: { type: 'string', description: 'Multi-line. Line 1 = WHY now. Then blank. Then "Source: WeekPlan ...". Then rationale.' },
                dependsOn:   { type: 'array', items: { type: 'string' }, description: 'blockIds this depends on. Empty if none.' },
                rationale:   { type: 'string', description: '≥ 20 chars. WHY this day + WHY this time + WHY this length.' },
              },
              required: ['blockId', 'objectiveId', 'title', 'startISO', 'endISO', 'description', 'dependsOn', 'rationale'],
            },
          },
          dependencies: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                from:   { type: 'string' },
                to:     { type: 'string' },
                reason: { type: 'string' },
              },
              required: ['from', 'to', 'reason'],
            },
          },
          rationale: { type: 'string', description: 'One paragraph — the shape of the week and why.' },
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
        required: ['objectives', 'blocks', 'dependencies', 'rationale', 'signalsDropped'],
      },
    }],
    messages: [{ role: 'user', content: buildUserMessage(args) }],
  });

  const toolBlock = resp.content.find((b) => b.type === 'tool_use');
  if (!toolBlock || toolBlock.type !== 'tool_use') {
    throw new Error(`plan-week: model did not call propose_week_plan (stop_reason=${resp.stop_reason})`);
  }
  return toolBlock.input as ProposedWeekPlan;
}

// ───────────────────────────────────────────────────────────────────────────
// Validation — programmatic, NOT prompt-based
// ───────────────────────────────────────────────────────────────────────────

export interface ValidationError {
  code:    'cycle' | 'dep_order' | 'overlap_real' | 'outside_hours' | 'rationale_too_short' | 'too_many_blocks' | 'unknown_objective' | 'unknown_dep' | 'invalid_range' | 'deadline_violation';
  blockId?: string;
  message:  string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

/**
 * Validate a proposed plan against hard constraints. Pure function.
 * Idempotent. Tested in isolation.
 */
export function validateProposedPlan(args: {
  proposed:       ProposedWeekPlan;
  /** Existing calendar events, partitioned. Backwards-compat: accepts
   *  the legacy `isSelfAuthored` field as a synonym for isAgentOwned. */
  existingEvents: Array<{ eventId: string; title: string; startISO: string; endISO: string; isAgentOwned?: boolean; isSelfAuthored?: boolean }>;
  workdayStartHour?: number;
  workdayEndHour?:   number;
}): ValidationResult {
  const errors: ValidationError[] = [];
  const startHour = args.workdayStartHour ?? WEEK_PLAN_DEFAULT_WORKDAY_START_HOUR;
  const endHour   = args.workdayEndHour   ?? WEEK_PLAN_DEFAULT_WORKDAY_END_HOUR;
  const { proposed } = args;

  // Block count
  if (proposed.blocks.length > WEEK_PLAN_MAX_BLOCKS) {
    errors.push({ code: 'too_many_blocks', message: `${proposed.blocks.length} blocks > max ${WEEK_PLAN_MAX_BLOCKS}` });
  }

  // Objective IDs the blocks reference must exist
  const objIds = new Set(proposed.objectives.map(o => o.objectiveId));
  const blkIds = new Set(proposed.blocks.map(b => b.blockId));
  const objDeadlines = new Map(proposed.objectives.map(o => [o.objectiveId, o.deadlineISO]));

  for (const b of proposed.blocks) {
    if (!objIds.has(b.objectiveId)) {
      errors.push({ code: 'unknown_objective', blockId: b.blockId, message: `block.objectiveId="${b.objectiveId}" not in objectives[]` });
    }
    if ((b.rationale ?? '').trim().length < WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS) {
      errors.push({ code: 'rationale_too_short', blockId: b.blockId, message: `rationale length ${(b.rationale ?? '').length} < ${WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS}` });
    }
    const start = new Date(b.startISO);
    const end   = new Date(b.endISO);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
      errors.push({ code: 'invalid_range', blockId: b.blockId, message: `bad [start, end]: ${b.startISO} → ${b.endISO}` });
      continue;
    }
    // Working hours — LOCAL time, parsed directly from the ISO string
    // so we don't depend on the Node process's TZ (the container runs
    // UTC; an ISO of "09:00:00+02:00" must be read as 09:00 local, not
    // 07:00 UTC). Regex: T(HH):(MM) before the offset.
    const localHM = (iso: string): [number, number] | null => {
      const m = iso.match(/T(\d{2}):(\d{2})/);
      return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : null;
    };
    const sH = localHM(b.startISO);
    const eH = localHM(b.endISO);
    if (sH && eH) {
      const startLocalH = sH[0];
      const endLocalH   = eH[0] + (eH[1] > 0 ? 1 : 0);
      if (startLocalH < startHour || endLocalH > endHour) {
        errors.push({ code: 'outside_hours', blockId: b.blockId, message: `[${b.startISO} → ${b.endISO}] outside ${startHour}-${endHour}h local workday` });
      }
    }
    // Overlap with USER-OWNED events only. Agent-owned events are
    // eligible for replacement (the reconciler will delete them if
    // they're not in target). Backwards-compat: treat the legacy
    // isSelfAuthored field as a synonym for isAgentOwned so older
    // callers / fixtures still validate.
    for (const ev of args.existingEvents) {
      const agentOwned = ev.isAgentOwned ?? ev.isSelfAuthored ?? false;
      if (agentOwned) continue;
      const evStart = new Date(ev.startISO).getTime();
      const evEnd   = new Date(ev.endISO).getTime();
      if (evStart < end.getTime() && evEnd > start.getTime()) {
        errors.push({ code: 'overlap_real', blockId: b.blockId, message: `overlaps real event "${ev.title}" [${ev.startISO} → ${ev.endISO}]` });
        break;
      }
    }
    // Deadline respect
    const dl = objDeadlines.get(b.objectiveId);
    if (dl) {
      const dlMs = new Date(dl).getTime();
      if (Number.isFinite(dlMs) && end.getTime() > dlMs) {
        errors.push({ code: 'deadline_violation', blockId: b.blockId, message: `block ends ${b.endISO} > objective deadline ${dl}` });
      }
    }
  }

  // dependsOn references
  for (const b of proposed.blocks) {
    for (const dep of b.dependsOn ?? []) {
      if (!blkIds.has(dep)) {
        errors.push({ code: 'unknown_dep', blockId: b.blockId, message: `dependsOn="${dep}" not in blocks[]` });
      } else {
        const depBlock = proposed.blocks.find(x => x.blockId === dep);
        if (depBlock) {
          const depEnd  = new Date(depBlock.endISO).getTime();
          const thisStart = new Date(b.startISO).getTime();
          if (Number.isFinite(depEnd) && Number.isFinite(thisStart) && depEnd > thisStart) {
            errors.push({
              code:    'dep_order',
              blockId: b.blockId,
              message: `block depends on ${dep} but ${dep}.endISO=${depBlock.endISO} > this.startISO=${b.startISO}`,
            });
          }
        }
      }
    }
  }

  // Cycle detection over the dependency graph (dependencies[] + blocks[].dependsOn)
  const edgesByFrom = new Map<string, string[]>();
  const addEdge = (from: string, to: string) => {
    const arr = edgesByFrom.get(from) ?? [];
    arr.push(to);
    edgesByFrom.set(from, arr);
  };
  for (const b of proposed.blocks) {
    for (const dep of b.dependsOn ?? []) addEdge(dep, b.blockId);
  }
  for (const d of proposed.dependencies ?? []) addEdge(d.from, d.to);
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>();
  function visit(node: string): boolean {
    const c = color.get(node) ?? WHITE;
    if (c === GRAY)  return true;
    if (c === BLACK) return false;
    color.set(node, GRAY);
    for (const nx of edgesByFrom.get(node) ?? []) {
      if (visit(nx)) return true;
    }
    color.set(node, BLACK);
    return false;
  }
  for (const b of proposed.blocks) {
    if (visit(b.blockId)) {
      errors.push({ code: 'cycle', message: `dependency cycle detected including block ${b.blockId}` });
      break;
    }
  }

  return { ok: errors.length === 0, errors };
}

// ───────────────────────────────────────────────────────────────────────────
// Public API
// ───────────────────────────────────────────────────────────────────────────

export interface PlanWeekResult {
  outcome:    'planned' | 'no_signals' | 'llm_failed' | 'validation_failed';
  plan?:      CanonicalWeekPlan;
  errors?:    ValidationError[];
  reason?:    string;
}

/**
 * Plan one week. Pure: produces a plan; does NOT write to Google
 * Calendar. The caller (apply layer / agent) decides when to apply.
 *
 * If validation fails on the first try, retries the LLM call once with
 * the validation errors appended to the user message. After that we
 * surface the errors honestly rather than silently degrading.
 */
export async function planWeek(opts: {
  tenantId:     TenantId;
  weekStartISO: string;
  weekEndISO:   string;
  /** Optional: skip the persistence step (used by tests). */
  persist?:     boolean;
}): Promise<PlanWeekResult> {
  const persist = opts.persist !== false;
  const signals = await gatherSignals(opts);
  const total = signals.commitments.length + signals.actionItems.length + signals.invoices.length + signals.recurringPatterns.length;
  if (total === 0) {
    return { outcome: 'no_signals', reason: 'no commitments, action items, invoices, or recurring patterns to plan around' };
  }

  let proposed: ProposedWeekPlan;
  try {
    proposed = await callLLMForPlan({ weekStartISO: opts.weekStartISO, weekEndISO: opts.weekEndISO, signals });
  } catch (err: any) {
    return { outcome: 'llm_failed', reason: err?.message ?? String(err) };
  }

  let validation = validateProposedPlan({ proposed, existingEvents: signals.existingEvents });
  if (!validation.ok) {
    // One retry with errors fed back. We surface the errors honestly
    // on second failure rather than silently writing a broken plan.
    try {
      const retryUser = buildUserMessage({ weekStartISO: opts.weekStartISO, weekEndISO: opts.weekEndISO, signals })
        + `\n\n---\nYour previous attempt failed validation with these errors:\n`
        + validation.errors.map(e => `  • [${e.code}]${e.blockId ? ` block=${e.blockId}` : ''}: ${e.message}`).join('\n')
        + `\n\nFix every error and re-emit propose_week_plan.`;
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error('ANTHROPIC_API_KEY required for retry');
      const client = new Anthropic({ apiKey });
      const resp = await client.messages.create({
        model: PLANNER_MODEL, max_tokens: 8192, system: PLAN_SYSTEM_PROMPT,
        tool_choice: { type: 'tool', name: 'propose_week_plan' },
        tools: (await callLLMForPlanToolsOnly()),
        messages: [{ role: 'user', content: retryUser }],
      });
      const toolBlock = resp.content.find((b) => b.type === 'tool_use');
      if (!toolBlock || toolBlock.type !== 'tool_use') {
        return { outcome: 'validation_failed', errors: validation.errors, reason: 'retry: model did not call propose_week_plan' };
      }
      proposed = toolBlock.input as ProposedWeekPlan;
      validation = validateProposedPlan({ proposed, existingEvents: signals.existingEvents });
      if (!validation.ok) {
        return { outcome: 'validation_failed', errors: validation.errors, reason: 'validation failed after one retry' };
      }
    } catch (err: any) {
      return { outcome: 'validation_failed', errors: validation.errors, reason: `retry failed: ${err?.message ?? err}` };
    }
  }

  // Materialise CanonicalWeekPlan with stable IDs.
  const planId = 'plan_' + randomUUID().replace(/-/g, '').slice(0, 24);
  const objIdMap = new Map<string, string>();
  const objectives: CanonicalWeekObjective[] = proposed.objectives.map(o => {
    const stable = 'obj_' + randomUUID().replace(/-/g, '').slice(0, 16);
    objIdMap.set(o.objectiveId, stable);
    const now = Date.now();
    const urgency = o.deadlineISO
      ? clamp(5 - Math.floor((new Date(o.deadlineISO).getTime() - now) / 86400_000 / 2), 1, 5)
      : 1;
    return {
      objectiveId:    stable,
      title:          o.title,
      source:         o.source,
      sourceRefs:     o.sourceRefs ?? [],
      deadlineISO:    o.deadlineISO ?? null,
      estimatedHours: Number(o.estimatedHours ?? 0),
      importance:     o.importance,
      urgency,
      rationale:      o.rationale,
    };
  });

  const blkIdMap = new Map<string, string>();
  for (const b of proposed.blocks) {
    blkIdMap.set(b.blockId, 'blk_' + randomUUID().replace(/-/g, '').slice(0, 16));
  }
  const blocks: CanonicalWeekBlock[] = proposed.blocks.map(b => {
    const stableBlk = blkIdMap.get(b.blockId)!;
    const objStable = objIdMap.get(b.objectiveId) ?? b.objectiveId;
    // unblocks[] is derived: every block that lists this one in dependsOn.
    const unblocks = proposed.blocks
      .filter(x => (x.dependsOn ?? []).includes(b.blockId))
      .map(x => blkIdMap.get(x.blockId)!);
    return {
      blockId:     stableBlk,
      objectiveId: objStable,
      title:       b.title,
      startISO:    b.startISO,
      endISO:      b.endISO,
      description: ensurePlanMarkerInDescription(b.description, planId, stableBlk),
      dependsOn:   (b.dependsOn ?? []).map(d => blkIdMap.get(d) ?? d),
      unblocks,
      rationale:   b.rationale,
      status:      'planned',
      eventId:     null,
    };
  });
  const dependencies: WeekPlanDependency[] = (proposed.dependencies ?? []).map(d => ({
    from:   blkIdMap.get(d.from) ?? d.from,
    to:     blkIdMap.get(d.to)   ?? d.to,
    reason: d.reason,
  }));

  // Snapshot of user-owned events the planner observed — persisted so
  // the UI can show "I planned around these".
  const preservedEvents = signals.existingEvents
    .filter((e) => !e.isAgentOwned)
    .map((e) => ({ eventId: e.eventId, title: e.title, startISO: e.startISO, endISO: e.endISO }));

  const plan: CanonicalWeekPlan = {
    planId,
    tenantId:      opts.tenantId,
    weekStartISO:  opts.weekStartISO,
    weekEndISO:    opts.weekEndISO,
    builtAt:       new Date(),
    modelUsed:     PLANNER_MODEL,
    objectives,
    blocks,
    preservedEvents,
    dependencies,
    signalsConsidered: total,
    signalsDropped:    proposed.signalsDropped ?? [],
    rationale:         proposed.rationale ?? '',
    status:            'proposed',
  };

  if (persist) {
    const db = await getTenantDb(opts.tenantId);
    // Mark prior plans for this same week as superseded.
    await db.collection('week_plans').updateMany(
      { weekStartISO: opts.weekStartISO, status: { $ne: 'superseded' } },
      { $set: { status: 'superseded' } },
    );
    await db.collection('week_plans').insertOne(plan as unknown as Document);
  }

  return { outcome: 'planned', plan };
}

// ───────────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────────

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function ensurePlanMarkerInDescription(desc: string, planId: string, blockId: string): string {
  const marker = `Source: WeekPlan ${planId}/${blockId}`;
  if (desc.includes(marker)) return desc;
  // Insert a "Source:" line after the first blank line, or append.
  const lines = desc.split('\n');
  const sourceIdx = lines.findIndex(l => l.trim().startsWith('Source:'));
  if (sourceIdx >= 0) {
    lines[sourceIdx] = marker;
  } else {
    lines.push('');
    lines.push(marker);
  }
  return lines.join('\n');
}

/** Helper that returns the same tools[] used in the main call. Kept
 *  separate so the retry path doesn't duplicate the schema literal. */
async function callLLMForPlanToolsOnly(): Promise<any[]> {
  // Inlined to avoid circular helper — the schema lives only in the
  // main call. For the retry we recreate the same tools[] via a fresh
  // capture. We accept the small duplication tax for readability.
  return [{
    name: 'propose_week_plan',
    description: 'Emit the structured WeekPlan DAG. The platform will validate and apply it.',
    input_schema: {
      type: 'object',
      properties: {
        objectives: { type: 'array', items: { type: 'object', properties: {
          objectiveId:    { type: 'string' }, title: { type: 'string' },
          source:         { type: 'string', enum: ['commitment', 'action_item', 'holded_invoice', 'recurring', 'manual'] },
          sourceRefs:     { type: 'array', items: { type: 'string' } },
          deadlineISO:    { type: 'string' }, estimatedHours: { type: 'number' },
          importance:     { type: 'integer', minimum: 1, maximum: 5 },
          rationale:      { type: 'string' },
        }, required: ['objectiveId', 'title', 'source', 'sourceRefs', 'estimatedHours', 'importance', 'rationale'] } },
        blocks: { type: 'array', items: { type: 'object', properties: {
          blockId: { type: 'string' }, objectiveId: { type: 'string' }, title: { type: 'string' },
          startISO: { type: 'string' }, endISO: { type: 'string' }, description: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } }, rationale: { type: 'string' },
        }, required: ['blockId', 'objectiveId', 'title', 'startISO', 'endISO', 'description', 'dependsOn', 'rationale'] } },
        dependencies: { type: 'array', items: { type: 'object', properties: {
          from: { type: 'string' }, to: { type: 'string' }, reason: { type: 'string' },
        }, required: ['from', 'to', 'reason'] } },
        rationale: { type: 'string' },
        signalsDropped: { type: 'array', items: { type: 'object', properties: {
          kind:    { type: 'string', enum: ['commitment', 'action_item', 'holded_invoice', 'recurring'] },
          refId:   { type: 'string' }, summary: { type: 'string' }, reason: { type: 'string' },
        }, required: ['kind', 'refId', 'summary', 'reason'] } },
      },
      required: ['objectives', 'blocks', 'dependencies', 'rationale', 'signalsDropped'],
    },
  }];
}

// Document type alias for the insertOne above (Mongo driver wants a
// generic interface; CanonicalWeekPlan satisfies it but TS needs the
// hint).
type Document = Record<string, unknown>;
