/**
 * stripe-agent — first integration agent under rev-4.
 *
 * Owns the full lifecycle for the Stripe integration:
 *   connect       — register Stripe MCP, surface OAuth URL or apikey form
 *   refresh       — scheduled sync: list_charges via mcporter, canonicalize, persist
 *   reauth        — token expired, ask user to reconnect
 *   summarize_charges — callable subgraph used by domain agents (cashflow, etc.)
 *
 * Every node reads tenantId from typed state, never from external input.
 * mcporter calls use the per-tenant config at /var/contra/tenants/<id>/mcporter.json.
 *
 * Reference: docs/architecture/decisions/0001-agentic-integration.md
 *            docs/architecture/bricks/data-model-multitenancy.md
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import {
  callToolForTenant,
  listToolsForTenant,
  upsertTenantMcpServer,
  removeTenantMcpServer,
} from '../../core/agents/mcp.js';
import {
  compileFor,
  invokeAgent,
  type ConnectResult,
} from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import { persistPayments } from '../../core/canonical/persist-payments.js';
import type { CanonicalPayment, CanonicalPaymentCustomer, PaymentStatus, PaymentMethod } from '../../core/canonical/payments.js';
// Re-export the canonical type so cashflow & friends import from one place.
export type { CanonicalPayment } from '../../core/canonical/payments.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const STRIPE_AGENT_ID = makeAgentId('stripe-agent');
export const STRIPE_MCP_SERVER_NAME = 'stripe';
export const STRIPE_MCP_URL = 'https://mcp.stripe.com';

// ---------------------------------------------------------------------------
// Canonical projection — Stripe Charge → CanonicalTransaction (CanonicalCharge type lives in ./types)
// ---------------------------------------------------------------------------

function projectStripeChargeToCanonical(raw: any): CanonicalPayment | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  return {
    paymentId:      raw.id,
    customerId:     typeof raw.customer === 'string' ? raw.customer : null,
    source:         'stripe',
    amount:         Number(raw.amount ?? 0),
    amountCaptured: Number(raw.amount_captured ?? raw.amount ?? 0),
    amountRefunded: Number(raw.amount_refunded ?? 0),
    currency:       String(raw.currency ?? 'usd').toUpperCase(),
    status:         mapStripeStatus(raw.status, Boolean(raw.refunded), Number(raw.amount_refunded ?? 0)),
    failureCode:    typeof raw.failure_code    === 'string' ? raw.failure_code    : null,
    failureMessage: typeof raw.failure_message === 'string' ? raw.failure_message : null,
    method:         mapStripePaymentMethod(raw.payment_method_details),
    cardBrand:      raw.payment_method_details?.card?.brand    ?? null,
    cardLast4:      raw.payment_method_details?.card?.last4    ?? null,
    cardCountry:    raw.payment_method_details?.card?.country  ?? null,
    description:    typeof raw.description    === 'string' ? raw.description    : null,
    invoiceId:      typeof raw.invoice         === 'string' ? raw.invoice        : null,
    subscriptionId: typeof raw.metadata?.subscription_id === 'string' ? raw.metadata.subscription_id : null,
    metadata:       (raw.metadata && typeof raw.metadata === 'object') ? raw.metadata : {},
    createdAt:      new Date((raw.created ?? 0) * 1000),
  };
}

function mapStripeStatus(stripeStatus: unknown, refunded: boolean, amountRefunded: number): PaymentStatus {
  if (refunded) return 'refunded';
  if (amountRefunded > 0) return 'partially_refunded';
  switch (String(stripeStatus)) {
    case 'succeeded':   return 'succeeded';
    case 'pending':     return 'pending';
    case 'failed':      return 'failed';
    default:            return 'pending';
  }
}

function mapStripePaymentMethod(details: any): PaymentMethod {
  if (!details || typeof details !== 'object') return 'other';
  if (details.card)        return 'card';
  if (details.us_bank_account || details.sepa_debit || details.ach_credit_transfer) return 'bank_transfer';
  if (details.link)        return 'link';
  if (details.wallet || details.apple_pay || details.google_pay) return 'wallet';
  return 'other';
}

// ===========================================================================
// CONNECT — agentic configuration: plan → execute → verify
// ===========================================================================
//
// Three-step flow:
//   1. plan          — call planner.ts (Claude tool-use) consulting the
//                      tenant's already-connected MCPs. Plan kind ∈ {oauth,
//                      apikey, cross-system-discovery}.
//   2. execute       — for 'oauth' → return authorize URL to wizard;
//                      for 'apikey' → return field list to wizard;
//                      for 'cross-system-discovery' → call the source MCP
//                      (e.g. gmail.search_messages), regex-extract the
//                      credential, fall through to verify.
//   3. verify        — listToolsForTenant against the now-configured server;
//                      success → status:connected; failure → status:error
//                      with the underlying message.

import {
  planConfiguration,
  buildConnectedContext,
  type ConfigurationPlan,
} from '../../core/agents/planner.js';
import {
  prepareAuthForServer,
  generatePkce,
  buildAuthorizeUrl,
  newPendingState,
  newPendingExpiry,
  type PendingOAuthSession,
} from '../../core/agents/oauth-bridge.js';
import { callToolForTenant as callToolForTenantInner } from '../../core/agents/mcp.js';

const STRIPE_INTEGRATION_NAME = 'Stripe';
const STRIPE_INTEGRATION_DESC = 'Online payments, subscriptions, revenue, customers.';
const STRIPE_DOCS_URL          = 'https://stripe.com/docs/keys';

const ConnectState = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  /** OAuth callback redirectUri — passed in by the route handler. */
  redirectUri: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  /** Filled by the planner node. */
  plan:        Annotation<ConfigurationPlan | null>({ default: () => null, reducer: (_, v) => v }),
  /** Final shape returned to caller. */
  result:      Annotation<ConnectResult | null>({ default: () => null, reducer: (_, v) => v }),
  /** When result.status === 'oauth-required', the in-flight OAuth session to
   *  be persisted in the user's express-session cookie by the route handler. */
  pendingOAuth: Annotation<PendingOAuthSession | null>({ default: () => null, reducer: (_, v) => v }),
});

const connectGraphBuilder = new StateGraph(ConnectState)
  // ── 1. Register the MCP server entry (idempotent)
  .addNode('register-server', async (state) => {
    await upsertTenantMcpServer(state.tenantId, STRIPE_MCP_SERVER_NAME, {
      url: STRIPE_MCP_URL,
      transport: 'http',
    });
    return {};
  })
  // ── 2. Plan via Claude
  .addNode('plan-config', async (state) => {
    try {
      const context = await buildConnectedContext(state.tenantId);
      const plan = await planConfiguration({
        tenantId:      state.tenantId,
        integrationId: 'stripe',
        integration: {
          name:        STRIPE_INTEGRATION_NAME,
          description: STRIPE_INTEGRATION_DESC,
          docsUrl:     STRIPE_DOCS_URL,
        },
        context,
      });
      console.log(`[stripe-agent] plan: kind=${plan.kind} reason=${plan.reason}`);
      return { plan };
    } catch (err: any) {
      console.warn(`[stripe-agent] planner unavailable, falling back to OAuth: ${err.message}`);
      // Planner failure (no API key, network error, etc.) shouldn't block — Stripe
      // is always OAuth, so we use that as the conservative fallback.
      return {
        plan: { kind: 'oauth', reason: 'Planner unavailable — defaulting to OAuth (the only viable path for Stripe).' } satisfies ConfigurationPlan,
      };
    }
  })
  // ── 3. Execute the plan
  .addNode('execute-oauth', async (state) => {
    const redirectUri = state.redirectUri || `${process.env.BASE_URL || 'http://localhost:3200'}/api/integrations/stripe/oauth/callback`;
    try {
      const prepared = await prepareAuthForServer({
        tenantId:    state.tenantId,
        serverName:  STRIPE_MCP_SERVER_NAME,
        serverUrl:   STRIPE_MCP_URL,
        redirectUri,
        scope:       state.plan?.kind === 'oauth' ? state.plan.scopes?.join(' ') : undefined,
      });
      const { codeVerifier, codeChallenge } = generatePkce();
      const oauthState = newPendingState();
      const authUrl = buildAuthorizeUrl({
        authorizationEndpoint: prepared.authorizationEndpoint,
        clientId:              prepared.clientId,
        redirectUri,
        scope:                 prepared.scope,
        state:                 oauthState,
        codeChallenge,
      });

      const pending: PendingOAuthSession = {
        tenantId:      state.tenantId,
        integrationId: 'stripe',
        serverName:    STRIPE_MCP_SERVER_NAME,
        serverUrl:     STRIPE_MCP_URL,
        clientId:      prepared.clientId,
        clientSecret:  prepared.clientSecret,
        codeVerifier,
        state:         oauthState,
        tokenEndpoint: prepared.tokenEndpoint,
        redirectUri,
        expiresAt:     newPendingExpiry(),
      };

      return {
        pendingOAuth: pending,
        result: {
          status:     'oauth-required' as const,
          authUrl,
          stateToken: oauthState,
        },
      };
    } catch (err: any) {
      return {
        result: {
          status:  'error' as const,
          message: `OAuth preparation failed: ${err.message}`,
        },
      };
    }
  })
  .addNode('execute-cross-system', async (state) => {
    if (state.plan?.kind !== 'cross-system-discovery') {
      return { result: { status: 'error' as const, message: 'execute-cross-system invoked with wrong plan kind' } };
    }
    try {
      const tool = await callToolForTenantInner(
        state.tenantId,
        state.plan.source,
        state.plan.tool,
        state.plan.args,
      );
      const text = extractTextFromMcpResult(tool);
      const re = new RegExp(state.plan.extractPattern);
      const match = text.match(re);
      if (!match || !match[1]) {
        // Discovery didn't find anything — fall through to OAuth
        return {
          plan:   { kind: 'oauth', reason: 'cross-system-discovery found no credential; falling back to OAuth.' } satisfies ConfigurationPlan,
        };
      }
      // Found a candidate. We don't auto-persist; surface to wizard with an
      // approval gate. (Storing scraped credentials without explicit user
      // consent violates AP-07.)
      return {
        result: {
          status: 'apikey-suggested' as any,             // wizard renders an approval gate
          suggestedKey: match[1],
          source: state.plan.source,
          reason: state.plan.reason,
        } as unknown as ConnectResult,
      };
    } catch (err: any) {
      return {
        plan:   { kind: 'oauth', reason: `cross-system-discovery failed (${err.message}); falling back to OAuth.` } satisfies ConfigurationPlan,
      };
    }
  })
  .addNode('execute-apikey', async (state) => {
    if (state.plan?.kind !== 'apikey') {
      return { result: { status: 'error' as const, message: 'execute-apikey invoked with wrong plan kind' } };
    }
    return {
      result: {
        status: 'apikey-required' as any,
        fields: state.plan.fields,
        reason: state.plan.reason,
      } as unknown as ConnectResult,
    };
  })
  .addEdge(START, 'register-server')
  .addEdge('register-server', 'plan-config')
  .addConditionalEdges('plan-config', (s) => {
    if (s.plan?.kind === 'oauth')                    return 'execute-oauth';
    if (s.plan?.kind === 'cross-system-discovery')   return 'execute-cross-system';
    if (s.plan?.kind === 'apikey')                   return 'execute-apikey';
    return END;
  })
  .addConditionalEdges('execute-cross-system', (s) => {
    // If discovery fell through, the plan was overwritten to 'oauth'; loop back
    if (s.result === null && s.plan?.kind === 'oauth') return 'execute-oauth';
    return END;
  })
  .addEdge('execute-oauth', END)
  .addEdge('execute-apikey', END);

export async function invokeConnect(
  tenantId: TenantId,
  redirectUri?: string,
): Promise<{ result: ConnectResult; pendingOAuth: PendingOAuthSession | null }> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: STRIPE_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, redirectUri: redirectUri ?? '' },
  });
  const final = result as { result: ConnectResult | null; pendingOAuth: PendingOAuthSession | null };
  return {
    result:       final.result       ?? { status: 'error', message: 'connect graph returned no result' },
    pendingOAuth: final.pendingOAuth ?? null,
  };
}

// ---------------------------------------------------------------------------
// Helper — extract text from an MCP tool result (varies by transport)
// ---------------------------------------------------------------------------

function extractTextFromMcpResult(result: any): string {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result?.content)) {
    return result.content
      .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('\n');
  }
  if (typeof result?.text === 'string') return result.text;
  return JSON.stringify(result);
}

// ===========================================================================
// SUMMARIZE CHARGES — callable subgraph, returns canonical
// ===========================================================================

const SummarizeChargesState = Annotation.Root({
  tenantId:    Annotation<TenantId>,
  window:      Annotation<string>({ default: () => '7d', reducer: (_, v) => v }),
  raw:         Annotation<unknown[]>({ default: () => [], reducer: (_, v) => v }),
  canonical:   Annotation<CanonicalPayment[]>({ default: () => [], reducer: (_, v) => v }),
  needsReauth: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const summarizeChargesBuilder = new StateGraph(SummarizeChargesState)
  .addNode('fetch', async (state) => {
    try {
      const result: any = await callToolForTenant(
        state.tenantId,
        STRIPE_MCP_SERVER_NAME,
        'list_charges',
        { limit: 100 },
      );
      // mcporter wraps tool results; charges array may live at result.data, result.content[0].text, or result directly
      const charges = extractChargesFromResult(result);
      return { raw: charges };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  .addNode('canonicalize', async (state) => {
    const canonical = state.raw
      .map(projectStripeChargeToCanonical)
      .filter((c): c is CanonicalPayment => c !== null);
    return { canonical };
  })
  .addNode('persist', async (state) => {
    if (state.canonical.length === 0) return {};
    // Writes Mongo `payments` + Mongo `payment_customers` + FalkorDB :Payment
    // + :PaymentCustomer + BY_CUSTOMER edges.
    const r = await persistPayments({
      tenantId: state.tenantId,
      payments: state.canonical,
    });
    console.log(`[stripe-agent] persisted: ${r.paymentsWritten} payments, ${r.customersWritten} customers, ${r.edgesWritten} edges`);
    return {};
  })
  .addEdge(START, 'fetch')
  .addConditionalEdges('fetch', (s) => (s.needsReauth ? END : 'canonicalize'))
  .addEdge('canonicalize', 'persist')
  .addEdge('persist', END);

function extractChargesFromResult(result: any): unknown[] {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.data)) return result.data;
  if (Array.isArray(result?.charges)) return result.charges;
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text);
          if (Array.isArray(parsed)) return parsed;
          if (Array.isArray(parsed?.data)) return parsed.data;
        } catch {/* ignore */}
      }
    }
  }
  return [];
}

export async function invokeSummarizeCharges(
  tenantId: TenantId,
  window: string = '7d',
): Promise<{ canonical: CanonicalPayment[]; needsReauth: boolean }> {
  const compiled = await compileFor(tenantId, summarizeChargesBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: STRIPE_AGENT_ID,
    graph: compiled,
    input: { tenantId, window },
  });
  const final = result as { canonical: CanonicalPayment[]; needsReauth: boolean };
  return { canonical: final.canonical ?? [], needsReauth: final.needsReauth ?? false };
}

// ===========================================================================
// REFRESH — scheduled sync. Just calls summarize_charges with no return.
// ===========================================================================

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const r = await invokeSummarizeCharges(tenantId, '7d');
  if (r.needsReauth) {
    console.warn(`[stripe-agent] refresh: needs reauth for tenant ${tenantId}`);
  } else {
    console.log(`[stripe-agent] refresh: persisted ${r.canonical.length} charges for tenant ${tenantId}`);
  }
  return { count: r.canonical.length, needsReauth: r.needsReauth };
}

// ===========================================================================
// DISCONNECT — drop MCP server entry, drain queues
// ===========================================================================

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, STRIPE_MCP_SERVER_NAME);
  // BullMQ job draining handled by the wizard endpoint, not here.
  console.log(`[stripe-agent] disconnected for tenant ${tenantId}`);
}
