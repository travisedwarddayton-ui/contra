/**
 * Pure diff reconciler for the WeekPlan target state.
 *
 * Travis 2026-05-12 directive: "the outcome is the purpose of the
 * plan, it seems the plan is bad." A planner that produces additions
 * to an already-broken calendar is not engineering — it's wishlist-
 * making. This module is the diff engine that makes plan outcomes
 * deterministic: given the current calendar + the target state, it
 * computes which events to delete, create, or keep.
 *
 * Three-bucket partition:
 *
 *   userOwned   — calendar events WITHOUT the agent-author marker.
 *                 NEVER touched. Just constraints for overlap.
 *   agentOwned  — calendar events WITH the marker. Eligible for the
 *                 diff. Each is either matched to a target block
 *                 (KEEP) or unmatched (DELETE).
 *   target      — the planner's desired set. Unmatched targets become
 *                 CREATEs.
 *
 * Matching rule: an existing agent-owned event matches a target
 * block iff title (case-insensitive, trimmed) is identical AND start
 * times are within MATCH_START_TOLERANCE_MS. We use a tolerant
 * comparison so a planner re-emit that puts the same block at the
 * same time doesn't churn it via delete+create.
 *
 * Defense-in-depth: the apply layer MUST also re-verify
 * isAgentAuthored() on every event before deleting. This module
 * computes intent; the apply layer enforces the safety filter at the
 * point of action.
 */

import type { CanonicalWeekBlock } from '../../core/canonical/week-plan.js';
import { isAgentAuthored } from '../../core/canonical/week-plan.js';

/** ±5 minutes — tolerant title-time match so re-emits don't churn. */
export const MATCH_START_TOLERANCE_MS = 5 * 60 * 1000;

export interface ExistingCalendarEvent {
  eventId:     string;
  title:       string;
  description: string | null;
  startISO:    string;
  endISO:      string;
}

export interface ReconcileDiff {
  /** Target blocks not present on the current calendar → must CREATE. */
  toCreate:    CanonicalWeekBlock[];
  /** Existing agent-owned events not in the target → must DELETE.
   *  Every entry here is guaranteed to satisfy isAgentAuthored —
   *  the diff refuses to recommend deleting a user-owned event. */
  toDelete:    ExistingCalendarEvent[];
  /** Pairs of (existing, target) where the existing event already
   *  satisfies the target — no action needed. */
  toKeep:      Array<{ existing: ExistingCalendarEvent; target: CanonicalWeekBlock }>;
  /** User-owned events the diff observed but did not touch. Returned
   *  so the apply layer can audit "we left these alone". */
  preserved:   ExistingCalendarEvent[];
}

/**
 * Compute the diff. Pure function — no I/O. Two callers want this:
 *   1. The apply layer (drives Google Calendar via the diff).
 *   2. The contract tests (verifies match logic without OAuth + tests
 *      that user-owned events are never in toDelete).
 */
export function reconcileWeek(args: {
  existing: ExistingCalendarEvent[];
  target:   CanonicalWeekBlock[];
}): ReconcileDiff {
  const { existing, target } = args;

  // Partition existing events by ownership.
  const agentOwned: ExistingCalendarEvent[] = [];
  const preserved:  ExistingCalendarEvent[] = [];
  for (const ev of existing) {
    if (isAgentAuthored(ev.description)) agentOwned.push(ev);
    else                                  preserved.push(ev);
  }

  // Build a normalised lookup key for matching: title-lower-trim + minute-bucketed start.
  // Use a 5-minute bucket so a re-emit with the same intent doesn't churn.
  const norm = (title: string) => title.trim().toLowerCase().replace(/\s+/g, ' ');
  const inTolerance = (a: number, b: number) => Math.abs(a - b) <= MATCH_START_TOLERANCE_MS;

  const matchedExistingIds = new Set<string>();
  const toKeep: ReconcileDiff['toKeep'] = [];
  const toCreate: CanonicalWeekBlock[] = [];

  for (const blk of target) {
    const blkStartMs = new Date(blk.startISO).getTime();
    if (!Number.isFinite(blkStartMs)) {
      // Malformed target block — let it through to toCreate so the
      // apply layer surfaces the actual error from Google rather
      // than silently dropping it here.
      toCreate.push(blk);
      continue;
    }
    const blkTitle = norm(blk.title);
    const match = agentOwned.find((ev) => {
      if (matchedExistingIds.has(ev.eventId)) return false;
      if (norm(ev.title) !== blkTitle) return false;
      const evStart = new Date(ev.startISO).getTime();
      if (!Number.isFinite(evStart)) return false;
      return inTolerance(evStart, blkStartMs);
    });
    if (match) {
      matchedExistingIds.add(match.eventId);
      toKeep.push({ existing: match, target: blk });
    } else {
      toCreate.push(blk);
    }
  }

  // Anything agent-owned not matched is orphaned → delete.
  const toDelete = agentOwned.filter((ev) => !matchedExistingIds.has(ev.eventId));

  // Defense-in-depth: refuse to put a non-agent-authored event in
  // toDelete even by accident. (The partition above already excludes
  // them, but the assertion below makes the invariant explicit.)
  for (const d of toDelete) {
    if (!isAgentAuthored(d.description)) {
      throw new Error(
        `reconcileWeek INVARIANT VIOLATED: toDelete contains a non-agent-authored event "${d.title}" (${d.eventId}). ` +
        `The reconciler MUST NEVER recommend deleting user-owned events.`,
      );
    }
  }

  return { toCreate, toDelete, toKeep, preserved };
}

/**
 * Summary stats for logs + UI. Doesn't change behaviour.
 */
export function diffSummary(diff: ReconcileDiff): {
  create: number;
  delete: number;
  keep:   number;
  preserve: number;
  net:    number;
} {
  return {
    create:   diff.toCreate.length,
    delete:   diff.toDelete.length,
    keep:     diff.toKeep.length,
    preserve: diff.preserved.length,
    net:      diff.toCreate.length - diff.toDelete.length,
  };
}
