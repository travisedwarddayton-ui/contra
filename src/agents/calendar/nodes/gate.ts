/**
 * gate node — preconditions check.
 *
 * Refuses cleanly when the planner can't legitimately produce a plan:
 *   • ANTHROPIC_API_KEY missing
 *   • week window malformed
 *   • no signals at all (we don't manufacture work from nothing —
 *     [[feedback_plan_quality_is_outcome]])
 *
 * Returns a discriminated gate result. The graph's conditional edge
 * routes 'pass' → select_objectives and 'refuse' → END with a structured
 * reason the chat surface can render verbatim.
 */

import type { GatheredSignal } from './gather-signals.js';

export type GateResult =
  | { status: 'pass' }
  | { status: 'refuse'; code: 'no_api_key' | 'bad_window' | 'no_signals'; reason: string };

export function runGate(input: {
  weekStartISO: string;
  weekEndISO:   string;
  signals:      GatheredSignal;
}): GateResult {
  if (!process.env.ANTHROPIC_API_KEY) {
    return { status: 'refuse', code: 'no_api_key', reason: 'ANTHROPIC_API_KEY not set — cannot reach the LLM' };
  }
  const ws = new Date(input.weekStartISO).getTime();
  const we = new Date(input.weekEndISO).getTime();
  if (!Number.isFinite(ws) || !Number.isFinite(we) || we <= ws) {
    return { status: 'refuse', code: 'bad_window', reason: `bad week window [${input.weekStartISO}, ${input.weekEndISO}]` };
  }
  const total =
    input.signals.commitments.length +
    input.signals.actionItems.length +
    input.signals.invoices.length +
    input.signals.recurringPatterns.length;
  if (total === 0) {
    return { status: 'refuse', code: 'no_signals',
      reason: 'no commitments, action items, invoices, or recurring patterns to plan around — refusing to manufacture work from nothing' };
  }
  return { status: 'pass' };
}
