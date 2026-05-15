/**
 * budget_capacity node — deterministic, NO LLM.
 *
 * Computes free slots per day in the target week given:
 *   • working hours [startHour, endHour) in user's local time
 *   • user-owned events (blocking)
 *   • the existing agent-owned events that the planner MAY choose to
 *     preserve or replace
 *
 * Output is the canonical "where can the LLM legitimately place
 * something" structure consumed by the per-kind shape subgraphs. They
 * never see the raw event list — they see a list of free slots and a
 * count of remaining minutes.
 *
 * This node is the difference between "planner places things and we
 * check overlap after" and "planner can only place things in legal
 * slots by construction". A 15-min free window cannot accommodate a
 * 60-min call; the shape node sees that and routes the call to a
 * different day, instead of emitting and bouncing off a validator.
 */

import { localDateFromISO } from '../../../core/canonical/week-plan.js';

export interface FreeSlot {
  /** YYYY-MM-DD (local). The day this slot belongs to. */
  date:        string;
  startISO:    string;
  endISO:      string;
  durationMin: number;
}

export interface CapacityByDay {
  date:           string;       // YYYY-MM-DD
  /** Total free minutes across all slots that day, after blocking
   *  user-owned events. */
  totalFreeMin:   number;
  slots:          FreeSlot[];
}

export interface BudgetCapacityInput {
  weekStartISO:     string;
  weekEndISO:       string;
  workdayStartHour: number;
  workdayEndHour:   number;
  existingEvents:   Array<{ startISO: string; endISO: string; isAgentOwned: boolean }>;
  /** When false, agent-owned events are treated like user-owned (their
   *  slot is unavailable). When true (default), they're invisible to
   *  the budget — the reconciler will replace them. */
  agentOwnedReplaceable?: boolean;
}

export function budgetCapacity(input: BudgetCapacityInput): CapacityByDay[] {
  const replaceable = input.agentOwnedReplaceable !== false;
  const blocking = input.existingEvents.filter(e => !e.isAgentOwned || !replaceable);

  // Build day list — the week is always 7 days but we iterate by local
  // date so summer-time transitions don't double-count. weekStartISO is
  // expected to be Monday 00:00 in user's local TZ.
  const days = enumerateLocalDays(input.weekStartISO, input.weekEndISO);

  const out: CapacityByDay[] = [];
  for (const date of days) {
    const dayStart = `${date}T${pad2(input.workdayStartHour)}:00:00${offsetFromISO(input.weekStartISO)}`;
    const dayEnd   = `${date}T${pad2(input.workdayEndHour)}:00:00${offsetFromISO(input.weekStartISO)}`;
    const dayStartMs = new Date(dayStart).getTime();
    const dayEndMs   = new Date(dayEnd).getTime();
    if (!Number.isFinite(dayStartMs) || !Number.isFinite(dayEndMs)) continue;

    // Collect intervals on this day that block placement.
    const blockingToday = blocking
      .map(e => ({ s: new Date(e.startISO).getTime(), t: new Date(e.endISO).getTime() }))
      .filter(({ s, t }) => Number.isFinite(s) && Number.isFinite(t) && t > dayStartMs && s < dayEndMs)
      .map(({ s, t }) => ({ s: Math.max(s, dayStartMs), t: Math.min(t, dayEndMs) }))
      .sort((a, b) => a.s - b.s);

    // Merge overlapping blocks.
    const merged: Array<{ s: number; t: number }> = [];
    for (const iv of blockingToday) {
      const last = merged[merged.length - 1];
      if (last && iv.s <= last.t) last.t = Math.max(last.t, iv.t);
      else merged.push({ ...iv });
    }

    // Subtract blocked intervals from the workday → free slots.
    const slots: FreeSlot[] = [];
    let cursor = dayStartMs;
    for (const iv of merged) {
      if (iv.s > cursor) {
        slots.push(makeSlot(date, cursor, iv.s, input.weekStartISO));
      }
      cursor = Math.max(cursor, iv.t);
    }
    if (cursor < dayEndMs) slots.push(makeSlot(date, cursor, dayEndMs, input.weekStartISO));

    out.push({
      date,
      totalFreeMin: slots.reduce((a, b) => a + b.durationMin, 0),
      slots,
    });
  }
  return out;
}

function makeSlot(date: string, sMs: number, tMs: number, refISO: string): FreeSlot {
  const offset = offsetFromISO(refISO);
  return {
    date,
    startISO:    formatLocalISO(sMs, offset),
    endISO:      formatLocalISO(tMs, offset),
    durationMin: (tMs - sMs) / 60_000,
  };
}

function enumerateLocalDays(weekStartISO: string, weekEndISO: string): string[] {
  const start = localDateFromISO(weekStartISO);
  const end   = localDateFromISO(weekEndISO);
  if (!start || !end) return [];
  const out: string[] = [];
  // Build dates by parsing YYYY-MM-DD and incrementing UTC days. The
  // result is offset-agnostic; we re-attach the offset when formatting.
  const startUtc = new Date(`${start}T00:00:00Z`).getTime();
  const endUtc   = new Date(`${end}T00:00:00Z`).getTime();
  for (let t = startUtc; t < endUtc; t += 86400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function offsetFromISO(iso: string): string {
  const m = iso.match(/(Z|[+-]\d{2}:\d{2})$/);
  return m ? m[1] : 'Z';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatLocalISO(ms: number, offset: string): string {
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
