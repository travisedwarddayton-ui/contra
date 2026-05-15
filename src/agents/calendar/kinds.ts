/**
 * Block kind taxonomy — runtime side.
 *
 * The canonical type lives in core/canonical/week-plan.ts; this module
 * adds the runtime helpers the CalendarPlanGraph needs:
 *
 *   • KIND_DESCRIPTIONS   — one-line prompt-facing description per kind
 *   • allowedDurationsFor — discrete enum of legal duration values
 *   • makeShapeToolSchema — kind-scoped Anthropic tool schema where the
 *                           tool LITERALLY CANNOT return a block outside
 *                           the kind's duration band
 *
 * Why per-kind tool schemas instead of one schema + validation? The
 * 2026-05-15 multi-day banner bug taught us that LLM prose constraints
 * ("never schedule outside working hours") get under-weighted when the
 * model is juggling 15 simultaneous rules. By moving the constraint
 * into the tool schema enum, the API itself rejects malformed output —
 * the validator becomes defense-in-depth, not the primary safeguard.
 */

import {
  type BlockKind,
  KIND_DURATION_BANDS,
} from '../../core/canonical/week-plan.js';

export { KIND_DURATION_BANDS } from '../../core/canonical/week-plan.js';
export type { BlockKind } from '../../core/canonical/week-plan.js';

/** All kinds in stable order. Used by the classify_objectives prompt
 *  and the shape_blocks fan-out. */
export const ALL_KINDS: readonly BlockKind[] = [
  'call', 'meeting', 'focus', 'admin', 'errand', 'review',
] as const;

/** One-sentence semantic description per kind — fed into the LLM
 *  prompts so the classifier and the per-kind shapers share a
 *  vocabulary. */
export const KIND_DESCRIPTIONS: Record<BlockKind, string> = {
  call:    'A phone or video call. Discrete point-event. Typically 15–60 minutes.',
  meeting: 'A scheduled human meeting with one or more participants. Typically 30–90 minutes.',
  focus:   'Deep work on a single objective. The longest legitimate block kind. 60–180 minutes.',
  admin:   'Clearing a batch of small tasks (inbox triage, paperwork, expense logging). 30–90 minutes.',
  errand:  'A short physical or admin task. 15–45 minutes.',
  review:  "Reviewing someone else's work or an async approval. 30–60 minutes.",
};

/**
 * Discrete legal durations for a given kind, in minutes, in 15-min
 * increments. Returning a discrete enum (vs an open range) lets us pin
 * the JSON-Schema `enum` keyword — the Anthropic API rejects any value
 * not in this list before it ever reaches our validator.
 */
export function allowedDurationsFor(kind: BlockKind): number[] {
  const band = KIND_DURATION_BANDS[kind];
  const out: number[] = [];
  for (let d = band.minMinutes; d <= band.maxMinutes; d += 15) out.push(d);
  return out;
}

/**
 * Build the Anthropic tool schema for the `shape_<kind>_block` tool.
 * The LLM is forced to call this tool when shaping a block of the
 * given kind; the schema's enum on `durationMinutes` plus the literal
 * `kind` constant means the API itself enforces the duration band.
 *
 * The output shape is deliberately MINIMAL: kind, objectiveId, title,
 * startISO (we own the date+time the LLM places it), durationMinutes
 * (we derive endISO), description, dependsOn, rationale. No endISO —
 * the platform computes it from startISO + durationMinutes so the
 * model can't drift a multi-day end past the start.
 */
export function makeShapeToolSchema(kind: BlockKind): {
  name:        string;
  description: string;
  input_schema: Record<string, unknown>;
} {
  const band = KIND_DURATION_BANDS[kind];
  return {
    name: `shape_${kind}_block`,
    description: `Emit one ${kind} block. ${KIND_DESCRIPTIONS[kind]} ` +
      `Duration MUST be one of ${allowedDurationsFor(kind).join(', ')} minutes. ` +
      `Start must be inside the user's working hours and inside the target week. ` +
      `Block END is computed by the platform as start + duration; you do NOT supply it.`,
    input_schema: {
      type: 'object',
      properties: {
        kind: {
          type:  'string',
          const: kind,
          description: 'Literal kind constant — must match the tool name.',
        },
        objectiveId: {
          type: 'string',
          description: 'Temp id of the objective this block serves (e.g. "obj_1").',
        },
        title: {
          type: 'string',
          description: `Short title (≤ 80 chars). Should read as a ${kind} on the calendar.`,
        },
        startISO: {
          type: 'string',
          description: 'ISO 8601 with timezone offset. The local day MUST be inside the target week and the local hour MUST be inside working hours.',
        },
        durationMinutes: {
          type: 'integer',
          enum: allowedDurationsFor(kind),
          description: `Duration in minutes. Default for this kind: ${band.defaultMinutes}.`,
        },
        description: {
          type: 'string',
          description: 'Multi-line. Line 1 = WHY now (one sentence). Then a blank line. Then the rationale. The platform appends the "Source: WeekPlan ..." marker.',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'blockIds this block depends on. Empty if none.',
        },
        rationale: {
          type: 'string',
          description: '≥ 20 chars. WHY this day + WHY this time + WHY this length.',
        },
      },
      required: ['kind', 'objectiveId', 'title', 'startISO', 'durationMinutes', 'description', 'dependsOn', 'rationale'],
    },
  };
}

/**
 * The raw shape the LLM returns from a `shape_<kind>_block` tool-use.
 * Identical across kinds (the schema differs only by enum constraint).
 */
export interface ShapedBlockToolInput {
  kind:            BlockKind;
  objectiveId:     string;
  title:           string;
  startISO:        string;
  durationMinutes: number;
  description:     string;
  dependsOn:       string[];
  rationale:       string;
}

/** Derive endISO from startISO + durationMinutes. Same semantics as
 *  `new Date(start.getTime() + minutes*60_000)`, but preserves the
 *  source timezone offset character-for-character — the Date round-trip
 *  would normalise to UTC and lose the original "+02:00" the user
 *  expects to see in week_plans. */
export function deriveEndISO(startISO: string, durationMinutes: number): string {
  // Pull off the offset suffix so we can reattach it after the math.
  const offsetMatch = startISO.match(/(Z|[+-]\d{2}:\d{2})$/);
  if (!offsetMatch) {
    // No offset — fall back to a UTC Date round-trip.
    const t = new Date(startISO).getTime();
    return new Date(t + durationMinutes * 60_000).toISOString();
  }
  const offset = offsetMatch[1];
  const base   = startISO.slice(0, startISO.length - offset.length);
  // Treat the base as local-relative to the offset. We can compute the
  // absolute instant via Date(startISO), add the duration, then format
  // the resulting instant in the SAME offset.
  const startMs = new Date(startISO).getTime();
  if (!Number.isFinite(startMs)) {
    // Malformed input — let the caller's validator catch it.
    return startISO;
  }
  const endMs = startMs + durationMinutes * 60_000;
  return formatISOWithOffset(endMs, offset);
}

/**
 * Format an absolute ms timestamp as an ISO 8601 string in the supplied
 * offset (e.g. "+02:00" or "Z"). Required because Date.prototype's
 * formatters either give UTC or the host TZ — neither matches "the
 * offset the original startISO carried".
 */
function formatISOWithOffset(ms: number, offset: string): string {
  if (offset === 'Z') return new Date(ms).toISOString();
  const sign = offset[0] === '+' ? 1 : -1;
  const [oh, om] = offset.slice(1).split(':').map(Number);
  const offsetMs = sign * (oh * 60 + om) * 60_000;
  const local = new Date(ms + offsetMs);
  const yyyy = local.getUTCFullYear();
  const MM   = String(local.getUTCMonth() + 1).padStart(2, '0');
  const dd   = String(local.getUTCDate()).padStart(2, '0');
  const hh   = String(local.getUTCHours()).padStart(2, '0');
  const mm   = String(local.getUTCMinutes()).padStart(2, '0');
  const ss   = String(local.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${MM}-${dd}T${hh}:${mm}:${ss}${offset}`;
}
