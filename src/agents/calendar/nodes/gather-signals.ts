/**
 * gather_signals node — parallel Mongo reads.
 *
 * The four signal kinds the planner reasons about (commitments, action
 * items, holded invoices, recurring patterns) come from independent
 * collections. The v1 plan-week.ts read three of them in parallel via
 * Promise.all and then issued the recurring-pattern lookup serially; we
 * now lift recurring into the same parallel batch so all I/O completes
 * in one round-trip.
 *
 * The node also pulls every existing calendar event in the target week
 * partitioned by agent-author marker so downstream nodes know which
 * slots are immovable and which are eligible for replacement.
 */

import { getTenantDb } from '../../../core/db/mongo.js';
import type { TenantId } from '../../../core/types/branded.js';
import { isAgentAuthored } from '../../../core/canonical/week-plan.js';

export interface GatheredSignal {
  commitments: Array<{ commitmentId: string; text: string; direction: 'outbound'|'inbound'; dueAt: Date | null; sourceMessageId: string }>;
  actionItems: Array<{ actionId: string; text: string; ownedByMe: boolean; dueAt: Date | null; sourceMessageId: string }>;
  invoices:    Array<{ transactionId: string; description: string | null; reference: string | null; amount: number; dueDate: Date | null; partyName: string | null }>;
  existingEvents: Array<{ eventId: string; title: string; description: string | null; startISO: string; endISO: string; isAgentOwned: boolean }>;
  recurringPatterns: Array<{ pattern: string; weekdayHour: string }>;
}

export interface GatherSignalsInput {
  tenantId:     TenantId;
  weekStartISO: string;
  weekEndISO:   string;
}

export async function gatherSignals(input: GatherSignalsInput): Promise<GatheredSignal> {
  const db = await getTenantDb(input.tenantId);
  const weekStart = new Date(input.weekStartISO);
  const weekEnd   = new Date(input.weekEndISO);
  const lookbackStart = new Date(weekStart.getTime() - 28 * 86400_000);
  const lookaheadEnd  = new Date(weekEnd.getTime()   + 14 * 86400_000);

  const [commitmentsRaw, actionItemsRaw, invoicesRaw, eventsRaw, recurringRaw] = await Promise.all([
    db.collection('commitments').find(
      { status: 'open' },
      { projection: { _id: 0, commitmentId: 1, text: 1, direction: 1, dueAt: 1, sourceMessageId: 1 } },
    ).toArray(),
    db.collection('action_items').find(
      { status: 'open' },
      { projection: { _id: 0, actionId: 1, text: 1, ownedByMe: 1, dueAt: 1, sourceMessageId: 1 } },
    ).toArray(),
    db.collection('transactions').find(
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
    db.collection('calendar_events').find(
      { startsAt: { $gte: lookbackStart, $lt: weekStart } },
      { projection: { _id: 0, title: 1, startsAt: 1 } },
    ).limit(200).toArray(),
  ]);

  const existingEvents = eventsRaw.map((e: any) => ({
    eventId:     String(e.eventId),
    title:       String(e.title ?? ''),
    description: e.description ?? null,
    startISO:    (e.startsAt instanceof Date ? e.startsAt : new Date(e.startsAt)).toISOString(),
    endISO:      (e.endsAt   instanceof Date ? e.endsAt   : new Date(e.endsAt)).toISOString(),
    isAgentOwned: isAgentAuthored(e.description ?? ''),
  }));

  // Recurring patterns — same heuristic as plan-week.ts v1: titles
  // repeating on the same weekday+hour ≥ 3 times over the lookback.
  const recurrenceTally = new Map<string, number>();
  for (const e of recurringRaw) {
    const start = (e as any).startsAt instanceof Date ? (e as any).startsAt : new Date((e as any).startsAt);
    const dow = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][start.getUTCDay()];
    const hr  = start.getUTCHours();
    const key = `${String((e as any).title ?? '').toLowerCase().trim()}|${dow}|${hr}`;
    recurrenceTally.set(key, (recurrenceTally.get(key) ?? 0) + 1);
  }
  const recurringPatterns: GatheredSignal['recurringPatterns'] = [];
  for (const [key, n] of recurrenceTally) {
    if (n < 3) continue;
    const [title, dow, hrStr] = key.split('|');
    recurringPatterns.push({ pattern: title, weekdayHour: `${dow} ${hrStr.padStart(2, '0')}:00` });
  }

  return {
    commitments: commitmentsRaw.map((c: any) => ({
      commitmentId:    String(c.commitmentId),
      text:            String(c.text ?? ''),
      direction:       c.direction,
      dueAt:           c.dueAt ? (c.dueAt instanceof Date ? c.dueAt : new Date(c.dueAt)) : null,
      sourceMessageId: String(c.sourceMessageId ?? ''),
    })),
    actionItems: actionItemsRaw.map((a: any) => ({
      actionId:        String(a.actionId),
      text:            String(a.text ?? ''),
      ownedByMe:       Boolean(a.ownedByMe),
      dueAt:           a.dueAt ? (a.dueAt instanceof Date ? a.dueAt : new Date(a.dueAt)) : null,
      sourceMessageId: String(a.sourceMessageId ?? ''),
    })),
    invoices: invoicesRaw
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
