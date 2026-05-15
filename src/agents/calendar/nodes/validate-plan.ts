/**
 * validate_plan node — programmatic defense-in-depth.
 *
 * The per-kind tool schemas already block the most common failure
 * modes (out-of-band durations, wrong kind, no endISO). This node
 * catches what the schemas can't:
 *
 *   • same-day invariant (start and end on the same local calendar
 *     day) — the structural fix to the 2026-05-15 multi-day banner bug.
 *     deriveEndISO should always satisfy this, but we re-check.
 *   • per-kind duration band (defense if a hand-crafted block sneaks in)
 *   • chain-wide max duration ceiling
 *   • working hours (LOCAL — parsed from the ISO offset)
 *   • no overlap with USER-OWNED events
 *   • dependsOn order respected (A.end ≤ B.start when B depends on A)
 *   • cycle detected (passed in from join_blocks)
 *   • feasibility (generations ≤ workdays in week)
 *   • rationale length
 *   • objective references valid
 *
 * Pure function. The graph routes validation failures to the repair
 * node with a narrow context.
 */

import {
  WEEK_PLAN_MAX_BLOCKS,
  WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS,
  WEEK_PLAN_MAX_BLOCK_MINUTES,
  WEEK_PLAN_DEFAULT_WORKDAY_START_HOUR,
  WEEK_PLAN_DEFAULT_WORKDAY_END_HOUR,
  isSameLocalDay,
  durationMinutes,
  KIND_DURATION_BANDS,
} from '../../../core/canonical/week-plan.js';
import type { JoinedBlocks } from './join-blocks.js';
import type { ProposedObjective } from './select-objectives.js';

export type ValidationCode =
  | 'cycle'
  | 'dep_order'
  | 'overlap_real'
  | 'outside_hours'
  | 'rationale_too_short'
  | 'too_many_blocks'
  | 'unknown_objective'
  | 'invalid_range'
  | 'multi_day_span'
  | 'bad_duration'
  | 'kind_band_violation'
  | 'deadline_violation'
  | 'infeasible_chain';

export interface ValidationError {
  code:    ValidationCode;
  blockId?: string;
  message:  string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

export interface ValidatePlanInput {
  joined:           JoinedBlocks;
  objectives:       ProposedObjective[];
  existingEvents:   Array<{ eventId: string; title: string; startISO: string; endISO: string; isAgentOwned: boolean }>;
  workdayStartHour?: number;
  workdayEndHour?:   number;
  workdaysInWeek?:   number;  // for feasibility check; default 5
}

export function validatePlan(input: ValidatePlanInput): ValidationResult {
  const errors: ValidationError[] = [];
  const startHour = input.workdayStartHour ?? WEEK_PLAN_DEFAULT_WORKDAY_START_HOUR;
  const endHour   = input.workdayEndHour   ?? WEEK_PLAN_DEFAULT_WORKDAY_END_HOUR;
  const maxDays   = input.workdaysInWeek   ?? 5;
  const { blocks, cycleDetected, generations } = input.joined;

  // Plan-level checks.
  if (blocks.length > WEEK_PLAN_MAX_BLOCKS) {
    errors.push({ code: 'too_many_blocks', message: `${blocks.length} blocks > max ${WEEK_PLAN_MAX_BLOCKS}` });
  }
  if (cycleDetected) {
    errors.push({ code: 'cycle', message: 'dependency cycle detected — some blocks were not topologically sortable' });
  }
  if (generations.length > maxDays) {
    errors.push({
      code:    'infeasible_chain',
      message: `dependency chain needs ${generations.length} sequential days; only ${maxDays} workdays available — split blocks or drop a dependency`,
    });
  }

  const objIds = new Set(input.objectives.map(o => o.objectiveId));
  const objDeadlines = new Map(input.objectives.map(o => [o.objectiveId, o.deadlineISO]));

  for (const b of blocks) {
    // Objective reference.
    if (!objIds.has(b.objectiveId)) {
      errors.push({ code: 'unknown_objective', blockId: b.blockId, message: `block.objectiveId="${b.objectiveId}" not in objectives[]` });
    }

    // Rationale length.
    if ((b.rationale ?? '').trim().length < WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS) {
      errors.push({ code: 'rationale_too_short', blockId: b.blockId, message: `rationale ${(b.rationale ?? '').length} < ${WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS}` });
    }

    // Range validity.
    const start = new Date(b.startISO);
    const end   = new Date(b.endISO);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
      errors.push({ code: 'invalid_range', blockId: b.blockId, message: `bad [start, end]: ${b.startISO} → ${b.endISO}` });
      continue;
    }

    // SAME-DAY INVARIANT — the structural fix to the multi-day banner bug.
    if (!isSameLocalDay(b.startISO, b.endISO)) {
      errors.push({
        code:    'multi_day_span',
        blockId: b.blockId,
        message: `block spans multiple local days [${b.startISO} → ${b.endISO}] — every block must start and end on the same calendar day`,
      });
    }

    // Duration bounds — chain-wide ceiling.
    const dur = durationMinutes(b.startISO, b.endISO);
    if (!Number.isFinite(dur) || dur < 15 || dur > WEEK_PLAN_MAX_BLOCK_MINUTES) {
      errors.push({ code: 'bad_duration', blockId: b.blockId, message: `duration ${dur}min outside [15, ${WEEK_PLAN_MAX_BLOCK_MINUTES}]` });
    }

    // Per-kind band.
    if (b.kind) {
      const band = KIND_DURATION_BANDS[b.kind];
      if (Number.isFinite(dur) && (dur < band.minMinutes || dur > band.maxMinutes)) {
        errors.push({
          code:    'kind_band_violation',
          blockId: b.blockId,
          message: `kind=${b.kind} duration ${dur}min outside band [${band.minMinutes}, ${band.maxMinutes}]`,
        });
      }
    }

    // Working hours — LOCAL time, parsed from the ISO offset.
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

    // Overlap with user-owned only.
    for (const ev of input.existingEvents) {
      if (ev.isAgentOwned) continue;
      const evStart = new Date(ev.startISO).getTime();
      const evEnd   = new Date(ev.endISO).getTime();
      if (evStart < end.getTime() && evEnd > start.getTime()) {
        errors.push({ code: 'overlap_real', blockId: b.blockId, message: `overlaps real event "${ev.title}" [${ev.startISO} → ${ev.endISO}]` });
        break;
      }
    }

    // Deadline respect.
    const dl = objDeadlines.get(b.objectiveId);
    if (dl) {
      const dlMs = new Date(dl).getTime();
      if (Number.isFinite(dlMs) && end.getTime() > dlMs) {
        errors.push({ code: 'deadline_violation', blockId: b.blockId, message: `block ends ${b.endISO} > objective deadline ${dl}` });
      }
    }
  }

  // dependsOn temporal order.
  for (const b of blocks) {
    for (const dep of b.dependsOn ?? []) {
      const depBlock = blocks.find(x => x.blockId === dep);
      if (!depBlock) continue;
      const depEnd = new Date(depBlock.endISO).getTime();
      const myStart = new Date(b.startISO).getTime();
      if (Number.isFinite(depEnd) && Number.isFinite(myStart) && depEnd > myStart) {
        errors.push({
          code:    'dep_order',
          blockId: b.blockId,
          message: `block depends on ${dep} but ${dep}.endISO=${depBlock.endISO} > this.startISO=${b.startISO}`,
        });
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
