/**
 * cashflow — first domain agent under rev-4.
 *
 * Composes integration agents to produce a multi-source cashflow Card:
 *   stripe-agent.summarize_charges   → income from Stripe
 *   holded-agent.summarize_cashflow  → income (invoices) + expense (purchases) from Holded
 *
 * Both run in parallel as subgraph invocations. The cashflow agent's job is
 * to aggregate, emit a Card with full provenance, and surface a Lobster-style
 * approval gate before delivery — the gate uses LangGraph's `interrupt()` so
 * the same machinery powers human-in-the-loop everywhere.
 *
 * No MCP tools of its own (per ADR rev-4 §"Domain agents"); all data comes
 * via subgraph calls into integration agents, which themselves emit canonical
 * entities. Cashflow only sees CanonicalCharge / CanonicalHoldedTxn shapes —
 * never raw Stripe/Holded JSON.
 *
 * Provenance + AP-07: every Card carries the contributing agents in
 * `provenance.sources`, the window, the row count, the primitive used.
 */

import { StateGraph, Annotation, START, END, interrupt } from '@langchain/langgraph';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import * as stripeAgent from '../stripe/graph.js';
import * as holdedAgent from '../holded/graph.js';
import { emitNumberCard, buildProvenance } from '../../core/cards/emit.js';
import type { Card } from '../../core/cards/types.js';
import { listTenantChannels, deliverMessage } from '../../core/channels/openclaw-bridge.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CASHFLOW_AGENT_ID = makeAgentId('cashflow');

// ---------------------------------------------------------------------------
// State — typed; tenantId required, sources accumulated, Card emitted
// ---------------------------------------------------------------------------

interface SourceContribution {
  source:       string;
  incomeCents:  number;
  expenseCents: number;
  rowCount:     number;
  reachable:    boolean;
}

const CashflowState = Annotation.Root({
  tenantId:        Annotation<TenantId>,
  windowDays:      Annotation<number>({ default: () => 7, reducer: (_, v) => v }),
  /** Each source's contribution. Reducer concatenates — both subgraphs run in parallel. */
  contributions:   Annotation<SourceContribution[]>({
    default: () => [],
    reducer: (left, right) => [...left, ...(Array.isArray(right) ? right : [right])],
  }),
  /** Whether the user approved the Card delivery in the interrupt step. */
  delivered:       Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  /** The emitted Card (set by emit-card node). */
  card:            Annotation<Card | null>({ default: () => null, reducer: (_, v) => v }),
});

// ---------------------------------------------------------------------------
// Subgraph caller nodes — fan out via standard parallel edges
// ---------------------------------------------------------------------------

const cashflowGraphBuilder = new StateGraph(CashflowState)
  .addNode('fetch-stripe', async (state) => {
    try {
      const r = await stripeAgent.invokeSummarizeCharges(state.tenantId, `${state.windowDays}d`);
      // CanonicalPayment shape: net = amountCaptured - amountRefunded for succeeded.
      // Failed/pending payments don't contribute.
      let income = 0, expense = 0;
      for (const p of r.canonical) {
        if (p.status === 'succeeded') {
          income  += p.amountCaptured;
          expense += p.amountRefunded;     // partial refunds reduce net
        } else if (p.status === 'refunded' || p.status === 'partially_refunded') {
          income  += p.amountCaptured;
          expense += p.amountRefunded;
        }
      }
      return {
        contributions: [{
          source:       'stripe-agent',
          incomeCents:  income,
          expenseCents: expense,
          rowCount:     r.canonical.length,
          reachable:    !r.needsReauth,
        }] as SourceContribution[],
      };
    } catch (err: any) {
      console.warn(`[cashflow] stripe-agent unreachable: ${err?.message}`);
      return {
        contributions: [{
          source:       'stripe-agent',
          incomeCents:  0,
          expenseCents: 0,
          rowCount:     0,
          reachable:    false,
        }] as SourceContribution[],
      };
    }
  })
  .addNode('fetch-holded', async (state) => {
    try {
      const r = await holdedAgent.invokeSummarizeCashflow(state.tenantId, state.windowDays);
      // holded-agent returns { summary, canonical } where summary already
      // computes income/expense from debit/credit semantics. We use it.
      return {
        contributions: [{
          source:       'holded-agent',
          incomeCents:  r.summary?.incomeCents  ?? 0,
          expenseCents: r.summary?.expenseCents ?? 0,
          rowCount:     r.canonical.length,
          reachable:    !r.needsReauth,
        }] as SourceContribution[],
      };
    } catch (err: any) {
      console.warn(`[cashflow] holded-agent unreachable: ${err?.message}`);
      return {
        contributions: [{
          source:       'holded-agent',
          incomeCents:  0,
          expenseCents: 0,
          rowCount:     0,
          reachable:    false,
        }] as SourceContribution[],
      };
    }
  })
  // ---- Aggregate + emit Card with full provenance ------------------------
  .addNode('emit-card', async (state) => {
    const totalIncome  = state.contributions.reduce((s, c) => s + c.incomeCents,  0);
    const totalExpense = state.contributions.reduce((s, c) => s + c.expenseCents, 0);
    const net          = totalIncome - totalExpense;
    const totalRows    = state.contributions.reduce((s, c) => s + c.rowCount, 0);
    const reachableSources = state.contributions
      .filter(c => c.reachable)
      .map(c => c.source);

    const windowEnd   = new Date();
    const windowStart = new Date(windowEnd.getTime() - state.windowDays * 86400_000);

    const provenance = buildProvenance({
      sources:     reachableSources,
      primitive:   'number',
      rowCount:    totalRows,
      params:      { windowDays: state.windowDays },
      windowStart,
      windowEnd,
    });

    const card = await emitNumberCard({
      tenantId:    state.tenantId,
      title:       `Net cashflow — last ${state.windowDays}d`,
      display:     formatEur(net),
      value:       net,
      unit:        'EUR_cents',
      subtitle:    `Income ${formatEur(totalIncome)} · Expense ${formatEur(totalExpense)} · ${totalRows} rows from ${reachableSources.length} source(s)`,
      provenance,
    });

    return { card };
  })
  // ---- AP-07 approval gate before delivery -------------------------------
  .addNode('approve-delivery', async (state) => {
    if (!state.card) return { delivered: false };
    // interrupt() pauses the graph; the wizard / channel surfaces the gate
    // to the user; resume(value) returns the approval decision. The full
    // checkpoint history is preserved in langgraph_checkpoints — the user
    // can review what was about to be delivered before approving.
    const decision = interrupt({
      kind:    'approve-card-delivery',
      cardId:  state.card.cardId,
      title:   state.card.title,
      display: state.card.display,
      sources: state.card.provenance.sources,
    });
    return { delivered: decision === 'approved' || decision === true };
  })
  // ---- Deliver to every bound channel after approval ---------------------
  .addNode('deliver', async (state) => {
    if (!state.delivered || !state.card) return {};
    const channels = await listTenantChannels(state.tenantId);
    if (channels.length === 0) {
      console.log(`[cashflow] no bound channels for tenant ${state.tenantId} — Card stays in dashboard only`);
      return {};
    }
    const card = state.card;
    const text = `*${card.title}*\n${card.display}${card.subtitle ? `\n_${card.subtitle}_` : ''}`;
    for (const ch of channels) {
      if (!ch.defaultRecipient) continue;
      const r = await deliverMessage({
        channel: ch.channel,
        to:      ch.defaultRecipient,
        body:    text,
      });
      if (!r.ok) {
        console.warn(`[cashflow] delivery to ${ch.channel}:${ch.defaultRecipient} failed: ${r.error}`);
      }
    }
    return {};
  })
  .addEdge(START, 'fetch-stripe')
  .addEdge(START, 'fetch-holded')
  .addEdge('fetch-stripe',  'emit-card')
  .addEdge('fetch-holded',  'emit-card')
  .addEdge('emit-card',     'approve-delivery')
  .addEdge('approve-delivery', 'deliver')
  .addEdge('deliver', END);

// ---------------------------------------------------------------------------
// invokeRun — produce a Card without the approval gate (for tests + scheduled)
// invokeWithApproval — full flow including interrupt; needs resume to complete
// ---------------------------------------------------------------------------

export async function invokeRun(
  tenantId: TenantId,
  windowDays: number = 7,
): Promise<{ card: Card | null; contributions: SourceContribution[] }> {
  const compiled = await compileFor(tenantId, cashflowGraphBuilder);
  // Run with a thread_id; the interrupt at approve-delivery will halt the flow.
  // We catch the interrupt and return the partial state — the caller decides
  // whether to resume.
  let final: any = null;
  try {
    const { result } = await invokeAgent({
      tenantId,
      agentId: CASHFLOW_AGENT_ID,
      graph:   compiled,
      input:   { tenantId, windowDays },
    });
    final = result;
  } catch (err: any) {
    // LangGraph throws GraphInterrupt — capture the partial state via the
    // checkpointer instead. For now: surface the card from the graph state
    // by reading the latest checkpoint. (Phase 2.5 will add a clean
    // "interrupt-aware" wrapper.)
    if (!/interrupt/i.test(String(err?.message ?? err))) throw err;
  }

  return {
    card:          final?.card          ?? null,
    contributions: final?.contributions ?? [],
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatEur(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs  = Math.abs(cents);
  const eur  = Math.floor(abs / 100);
  const c    = abs % 100;
  return `${sign}€${eur.toLocaleString('en-US')}.${String(c).padStart(2, '0')}`;
}
