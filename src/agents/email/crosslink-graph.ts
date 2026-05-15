/**
 * EmailCrossLinkGraph — Phase γ.
 *
 * Per-tenant LangGraph that connects :Email nodes across domains:
 *
 *   START
 *     → load_unlinked_emails        (last N days, no existing crosslink)
 *     → link_invites                (invite-email → :CalendarEvent strict match)
 *     → link_transactions           (regex + 3-signal score → :Transaction)
 *     → link_vector_events          (voyage-3-lite cosine fallback)
 *     → persist                     (Mongo email_links + FalkorDB edges)
 *   END / mark_failed
 *
 * Idempotent — all writes MERGE on (messageId, targetKind, targetId).
 * Cost per pass ~one Voyage batch for emails + one for events: under
 * $0.0002 for a 90d corpus of ~500 emails.
 *
 * Travis 2026-05-12 phase γ directive ("Start with first and keep
 * going" → α, β, then γ).
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { getTenantDb } from '../../core/db/mongo.js';
import { generateEmbeddingsBatch } from '../../core/embeddings.js';
import type { TenantId } from '../../core/types/branded.js';
import type {
  CanonicalEmailEventLink,
  CanonicalEmailTransactionLink,
} from '../../core/canonical/email-crosslinks.js';
import {
  EVENT_INVITE_WINDOW_DAYS,
  EVENT_VECTOR_WINDOW_DAYS,
  EVENT_VECTOR_THRESHOLD,
} from '../../core/canonical/email-crosslinks.js';
import {
  extractInvoiceCandidates,
  scoreTransactionLink,
  shouldLinkTransaction,
  isInviteEmail,
  stripInvitePrefix,
  subjectMatchesEvent,
  buildEmailLinkText,
  buildEventLinkText,
  cosineSim,
} from './cross-link.js';
import { persistEmailCrossLinks } from '../../core/canonical/persist-crosslinks.js';

export type CrossLinkOutcome =
  | 'linked'
  | 'no_emails'
  | 'embed_failed'
  | 'persist_failed';

export interface EmailCrossLinkResult {
  outcome:                 CrossLinkOutcome;
  windowDays:              number;
  emailsScanned:           number;
  eventLinksWritten:       number;
  transactionLinksWritten: number;
  inviteMatches:           number;
  vectorMatches:           number;
  reason?:                 string;
}

interface EmailRecord {
  messageId:      string;
  threadId:       string | null;
  subject:        string;
  fromAddress:    string;
  bodyText:       string;
  receivedAt:     Date;
}

interface EventRecord {
  eventId:     string;
  // CanonicalCalendarEvent calls it `title` (NOT Google's `summary`).
  // Reading the wrong field returns undefined and crashes downstream
  // at .slice / .toLowerCase. Stay aligned with canonical/calendar.ts.
  title:       string;
  description: string | null;
  location:    string | null;
  startsAt:    Date;
}

interface TxnRecord {
  transactionId: string;
  reference:     string | null;
  amount:        number;
  partyName:     string | null;
  partyEmail?:   string | null;
  date:          Date;
}

const State = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  windowDays:  Annotation<number>({ default: () => 90, reducer: (_, v) => v }),
  emails:      Annotation<EmailRecord[]>({ default: () => [], reducer: (_, v) => v }),
  // Built mid-graph
  eventLinks:  Annotation<CanonicalEmailEventLink[]>({ default: () => [], reducer: (_, v) => v }),
  txnLinks:    Annotation<CanonicalEmailTransactionLink[]>({ default: () => [], reducer: (_, v) => v }),
  inviteMatches: Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  vectorMatches: Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  // Result of persist
  persisted:   Annotation<{ eventLinksWritten: number; transactionLinksWritten: number } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
  // Terminal
  failed:      Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  outcome:     Annotation<CrossLinkOutcome>({ default: () => 'linked', reducer: (_, v) => v }),
  reason:      Annotation<string>({ default: () => '', reducer: (_, v) => v }),
});

type S = typeof State.State;

// ── Nodes ──────────────────────────────────────────────────────────────────

async function loadUnlinkedEmailsNode(s: S): Promise<Partial<S>> {
  const db = await getTenantDb(s.tenantId);
  const since = new Date(Date.now() - s.windowDays * 86400_000);
  const docs = await db.collection('emails').find(
    { receivedAt: { $gte: since } },
    {
      projection: {
        _id: 0,
        messageId: 1, threadId: 1, subject: 1, fromAddress: 1,
        bodyText: 1, snippet: 1, receivedAt: 1,
      },
    },
  ).sort({ receivedAt: -1 }).toArray();
  if (docs.length === 0) {
    return { failed: true, outcome: 'no_emails', reason: 'no emails in window' };
  }
  const emails: EmailRecord[] = docs.map((m: any) => ({
    messageId:   m.messageId,
    threadId:    m.threadId ?? null,
    subject:     m.subject ?? '',
    fromAddress: (m.fromAddress ?? '').toLowerCase(),
    bodyText:    (m.bodyText ?? m.snippet ?? ''),
    receivedAt:  m.receivedAt instanceof Date ? m.receivedAt : new Date(m.receivedAt),
  }));
  return { emails };
}

async function linkInvitesNode(s: S): Promise<Partial<S>> {
  const invites = s.emails.filter(e => isInviteEmail({ fromAddress: e.fromAddress, subject: e.subject }));
  if (invites.length === 0) return {};

  const db = await getTenantDb(s.tenantId);
  const now = new Date();
  // Pull candidate events in the union of all invite windows. Single
  // query so we don't hammer Mongo per email.
  const lo = new Date(Math.min(...invites.map(i => i.receivedAt.getTime())) - EVENT_INVITE_WINDOW_DAYS * 86400_000);
  const hi = new Date(Math.max(...invites.map(i => i.receivedAt.getTime())) + EVENT_INVITE_WINDOW_DAYS * 86400_000);
  const events = await db.collection('calendar_events').find(
    { startsAt: { $gte: lo, $lte: hi } },
    { projection: { _id: 0, eventId: 1, title: 1, description: 1, location: 1, startsAt: 1 } },
  ).toArray() as unknown as EventRecord[];

  const links: CanonicalEmailEventLink[] = [];
  let inviteMatches = 0;
  for (const e of invites) {
    const targetName = stripInvitePrefix(e.subject);
    const windowLo = new Date(e.receivedAt.getTime() - EVENT_INVITE_WINDOW_DAYS * 86400_000);
    const windowHi = new Date(e.receivedAt.getTime() + EVENT_INVITE_WINDOW_DAYS * 86400_000);
    for (const ev of events) {
      const start = ev.startsAt instanceof Date ? ev.startsAt : new Date(ev.startsAt as unknown as string);
      if (start < windowLo || start > windowHi) continue;
      const evTitle = ev.title ?? '';
      if (!subjectMatchesEvent(targetName, evTitle)) continue;
      links.push({
        messageId:      e.messageId,
        sourceThreadId: e.threadId,
        targetKind:     'CalendarEvent',
        targetId:       ev.eventId,
        matchSource:    'invite',
        score:          null,
        evidence:       evTitle.slice(0, 200),
        createdAt:      now,
      });
      inviteMatches += 1;
      break; // one invite ≈ one event; first window match wins
    }
  }
  return { eventLinks: links, inviteMatches };
}

async function linkTransactionsNode(s: S): Promise<Partial<S>> {
  const db = await getTenantDb(s.tenantId);
  const now = new Date();

  // 1. Sweep all emails for invoice-number candidates.
  const refByEmail = new Map<string, string[]>();
  const allRefs = new Set<string>();
  for (const e of s.emails) {
    const refs = extractInvoiceCandidates(e.bodyText);
    if (refs.length === 0) continue;
    refByEmail.set(e.messageId, refs);
    for (const r of refs) allRefs.add(r);
  }
  if (allRefs.size === 0) return { txnLinks: [] };

  // 2. Single Mongo round-trip resolves all referenced transactions.
  //    Case-insensitive comparison via a single $in over upper-cased refs.
  const txnDocs = await db.collection('transactions').find(
    { reference: { $in: Array.from(allRefs).map(r => new RegExp(`^${r}$`, 'i')) } },
    {
      projection: {
        _id: 0,
        transactionId: 1, reference: 1, amount: 1,
        partyName: 1, partyId: 1, date: 1,
      },
    },
  ).toArray() as unknown as TxnRecord[];
  if (txnDocs.length === 0) return { txnLinks: [] };

  // Index transactions by upper-cased reference for fast lookup.
  const txnsByRef = new Map<string, TxnRecord[]>();
  for (const t of txnDocs) {
    if (!t.reference) continue;
    const key = t.reference.toUpperCase();
    const list = txnsByRef.get(key) ?? [];
    list.push(t);
    txnsByRef.set(key, list);
  }

  // 3. Score each candidate; gate on confidence floor.
  const links: CanonicalEmailTransactionLink[] = [];
  for (const e of s.emails) {
    const refs = refByEmail.get(e.messageId);
    if (!refs) continue;
    for (const ref of refs) {
      const txns = txnsByRef.get(ref);
      if (!txns) continue;
      for (const txn of txns) {
        const score = scoreTransactionLink({
          emailBody:     e.bodyText,
          senderAddress: e.fromAddress,
          candidate: {
            transactionId: txn.transactionId,
            reference:     ref,
            amount:        txn.amount,
            partyName:     txn.partyName,
          },
        });
        if (!shouldLinkTransaction(score)) continue;
        links.push({
          messageId:       e.messageId,
          sourceThreadId:  e.threadId,
          targetKind:      'Transaction',
          targetId:        txn.transactionId,
          reference:       ref,
          amountConfirmed: score.amountConfirmed,
          partyConfirmed:  score.partyConfirmed,
          confidence:      score.confidence,
          createdAt:       now,
        });
      }
    }
  }
  return { txnLinks: links };
}

async function linkVectorEventsNode(s: S): Promise<Partial<S>> {
  // Skip emails already linked via invite (don't re-link the same pair).
  const invitedMessageIds = new Set(s.eventLinks.map(l => l.messageId));
  const candidates = s.emails.filter(e => !invitedMessageIds.has(e.messageId));
  if (candidates.length === 0) return {};

  const db = await getTenantDb(s.tenantId);
  const now = new Date();
  const lo = new Date(Math.min(...candidates.map(e => e.receivedAt.getTime())) - EVENT_VECTOR_WINDOW_DAYS * 86400_000);
  const hi = new Date(Math.max(...candidates.map(e => e.receivedAt.getTime())) + EVENT_VECTOR_WINDOW_DAYS * 86400_000);
  const events = await db.collection('calendar_events').find(
    { startsAt: { $gte: lo, $lte: hi } },
    { projection: { _id: 0, eventId: 1, title: 1, description: 1, location: 1, startsAt: 1 } },
  ).toArray() as unknown as EventRecord[];
  if (events.length === 0) return {};

  // Embed emails + events in one batch each.
  const emailTexts = candidates.map(e => buildEmailLinkText({ subject: e.subject, bodyText: e.bodyText }));
  const eventTexts = events.map(v => buildEventLinkText({ summary: v.title ?? '', description: v.description ?? null, location: v.location ?? null }));

  let emailVecs: number[][];
  let eventVecs: number[][];
  try {
    [emailVecs, eventVecs] = await Promise.all([
      generateEmbeddingsBatch(emailTexts),
      generateEmbeddingsBatch(eventTexts),
    ]);
  } catch (err: any) {
    return { failed: true, outcome: 'embed_failed', reason: `embed: ${err?.message ?? err}` };
  }

  const links: CanonicalEmailEventLink[] = [...s.eventLinks];
  let vectorMatches = 0;
  for (let i = 0; i < candidates.length; i++) {
    const email = candidates[i];
    const evec  = emailVecs[i];
    let best = -1;
    let bestEvent: EventRecord | null = null;
    for (let j = 0; j < events.length; j++) {
      const ev = events[j];
      const start = ev.startsAt instanceof Date ? ev.startsAt : new Date(ev.startsAt as unknown as string);
      const dayDelta = Math.abs(start.getTime() - email.receivedAt.getTime()) / 86400_000;
      if (dayDelta > EVENT_VECTOR_WINDOW_DAYS) continue;
      const s = cosineSim(evec, eventVecs[j]);
      if (s > best) { best = s; bestEvent = ev; }
    }
    if (bestEvent && best >= EVENT_VECTOR_THRESHOLD) {
      links.push({
        messageId:      email.messageId,
        sourceThreadId: email.threadId,
        targetKind:     'CalendarEvent',
        targetId:       bestEvent.eventId,
        matchSource:    'vector',
        score:          Number(best.toFixed(4)),
        evidence:       (bestEvent.title ?? '').slice(0, 200),
        createdAt:      now,
      });
      vectorMatches += 1;
    }
  }
  return { eventLinks: links, vectorMatches };
}

async function persistNode(s: S): Promise<Partial<S>> {
  try {
    const r = await persistEmailCrossLinks({
      tenantId:    s.tenantId,
      eventLinks:  s.eventLinks,
      txnLinks:    s.txnLinks,
    });
    return { persisted: r };
  } catch (err: any) {
    return { failed: true, outcome: 'persist_failed', reason: `persist: ${err?.message ?? err}` };
  }
}

async function markFailedNode(_s: S): Promise<Partial<S>> { return {}; }

const stopIfFailed = (next: string) => (s: S) => (s.failed ? 'mark_failed' : next);

export function buildEmailCrossLinkGraph() {
  return new StateGraph(State)
    .addNode('load_unlinked_emails', loadUnlinkedEmailsNode)
    .addNode('link_invites',         linkInvitesNode)
    .addNode('link_transactions',    linkTransactionsNode)
    .addNode('link_vector_events',   linkVectorEventsNode)
    .addNode('persist',              persistNode)
    .addNode('mark_failed',          markFailedNode)
    .addEdge(START, 'load_unlinked_emails')
    .addConditionalEdges('load_unlinked_emails', stopIfFailed('link_invites'),       ['link_invites',       'mark_failed'])
    .addEdge('link_invites',      'link_transactions')
    .addEdge('link_transactions', 'link_vector_events')
    .addConditionalEdges('link_vector_events',   stopIfFailed('persist'),            ['persist',            'mark_failed'])
    .addConditionalEdges('persist',              stopIfFailed(END),                  [END,                  'mark_failed'])
    .addEdge('mark_failed', END);
}

let compiled: ReturnType<ReturnType<typeof buildEmailCrossLinkGraph>['compile']> | null = null;

/**
 * Run one cross-link pass over the tenant's recent email corpus.
 * Idempotent — re-runs do not duplicate edges.
 */
export async function runEmailCrossLinkRefresh(opts: {
  tenantId:    TenantId;
  windowDays?: number;
}): Promise<EmailCrossLinkResult> {
  if (!compiled) compiled = buildEmailCrossLinkGraph().compile();
  const result = await compiled.invoke({
    tenantId:   opts.tenantId,
    windowDays: opts.windowDays ?? 90,
  } as S) as S;
  if (result.failed) {
    return {
      outcome:                 result.outcome,
      windowDays:              result.windowDays,
      emailsScanned:           result.emails?.length ?? 0,
      eventLinksWritten:       0,
      transactionLinksWritten: 0,
      inviteMatches:           result.inviteMatches ?? 0,
      vectorMatches:           result.vectorMatches ?? 0,
      reason:                  result.reason,
    };
  }
  return {
    outcome:                 'linked',
    windowDays:              result.windowDays,
    emailsScanned:           result.emails.length,
    eventLinksWritten:       result.persisted?.eventLinksWritten       ?? 0,
    transactionLinksWritten: result.persisted?.transactionLinksWritten ?? 0,
    inviteMatches:           result.inviteMatches,
    vectorMatches:           result.vectorMatches,
  };
}
