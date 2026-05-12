/**
 * holded-agent — Spanish accounting integration.
 *
 * Stripe-agent shape, mirrored:
 *   connect              — register the self-hosted mcp-holded stdio server
 *                          in tenant's mcporter.json with HOLDED_API_KEY
 *                          plumbed through as env. Probe-tools to confirm.
 *   refresh              — scheduled sync: list_invoices + list_purchases via
 *                          mcporter, canonicalize, persist to per-tenant Mongo.
 *   summarize_cashflow   — callable subgraph used by domain agents (cashflow).
 *                          Returns net = invoices_total - purchases_total over
 *                          a window, plus a per-direction breakdown.
 *
 * Holded does not have OAuth — only API keys via Dashboard. So the connect
 * graph follows the apikey path of the planner; agentic configuration here
 * is mostly: "register the MCP server with the user-supplied key, probe to
 * verify it works."
 *
 * The MCP server itself is `src/mcp-servers/holded/server.ts` (stdio).
 * Per-tenant API keys are passed as env to the spawned process via
 * mcporter's stdio-transport `env` block.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  callToolForTenant,
  listToolsForTenant,
  upsertTenantMcpServer,
  removeTenantMcpServer,
} from '../../core/agents/mcp.js';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import { deactivateAgentConfig } from '../registry.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import { persistFinanceTransactions } from '../../core/canonical/persist-finance.js';
import type { CanonicalTransaction } from '../../core/canonical/finance.js';
export type { CanonicalTransaction } from '../../core/canonical/finance.js';
import {
  loadHoldedCert,
  saveHoldedCert,
  clearHoldedCert,
  type CertMetadata,
} from '../../core/holded/cert-storage.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const HOLDED_AGENT_ID         = makeAgentId('holded-agent');
export const HOLDED_MCP_SERVER_NAME  = 'holded';

/**
 * Resolve the on-disk path to the compiled mcp-holded server. In dev (tsx),
 * we resolve to the source .ts and rely on tsx to interpret. In production
 * (node + tsc-built dist/), we use the compiled .js.
 *
 * Environment override: HOLDED_MCP_COMMAND_PATH for testing or vendoring.
 */
function holdedMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.HOLDED_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.HOLDED_MCP_COMMAND_PATH] };
  }
  // Default to the compiled output the Dockerfile will produce (npm run build → dist/).
  // tsx-driven dev runs use the override env var.
  return { command: 'node', args: [path.resolve('dist/mcp-servers/holded/server.js')] };
}

// ---------------------------------------------------------------------------
// CONNECT — register stdio MCP server with tenant's API key
// ---------------------------------------------------------------------------

export interface HoldedConnectInput {
  tenantId: TenantId;
  apiKey:   string;       // user-supplied via the wizard apikey form
}

const ConnectState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  apiKey:   Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  result:   Annotation<{ status: 'connected' | 'error'; tools?: Array<{ name: string; description?: string }>; message?: string } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
});

/**
 * Build the env block for the mcp-holded stdio spawn. Always carries the API
 * key; carries the digital cert (PKCS#12 + passphrase) when one has been
 * uploaded for this tenant. mcp-holded reads HOLDED_CERT_PFX_BASE64 +
 * HOLDED_CERT_PASSPHRASE for the cert_status tool and (later) Verifactu /
 * AEAT / DEHU tools.
 */
async function buildMcpHoldedEnv(tenantId: TenantId, apiKey: string): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    HOLDED_API_KEY: apiKey,
    // Required by the graph-backed `query_transactions` / `query_parties`
    // tools — they read from the tenant's Mongo via these env vars (the
    // refresh pipeline writes there via persistFinanceTransactions).
    MONGO_URI: process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra',
    TENANT_ID: tenantId,
    // Required by the `find_similar_transactions` RAG tool — it embeds
    // the user's query with voyage-finance-2 (matching what
    // embed_transactions in IngestionGraph wrote into Mongo) and cosine-
    // ranks the corpus. Travis 2026-05-12 directive: financial RAG must
    // use voyage-finance-2 end-to-end.
    ...(process.env.VOYAGE_API_KEY ? { VOYAGE_API_KEY: process.env.VOYAGE_API_KEY } : {}),
  };
  const cert = await loadHoldedCert(tenantId);
  if (cert) {
    env.HOLDED_CERT_PFX_BASE64 = cert.pfxBase64;
    env.HOLDED_CERT_PASSPHRASE = cert.passphrase;
  }
  return env;
}

const connectGraphBuilder = new StateGraph(ConnectState)
  .addNode('register-server', async (state) => {
    if (!state.apiKey) {
      return { result: { status: 'error' as const, message: 'No API key supplied' } };
    }
    const cmd = holdedMcpStdioCommand();
    const env = await buildMcpHoldedEnv(state.tenantId, state.apiKey);
    await upsertTenantMcpServer(state.tenantId, HOLDED_MCP_SERVER_NAME, {
      command: cmd.command,
      args:    cmd.args,
      transport: 'stdio',
      env,
    });
    return {};
  })
  .addNode('verify', async (state) => {
    if (state.result?.status === 'error') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, HOLDED_MCP_SERVER_NAME);
      return {
        result: {
          status: 'connected' as const,
          tools: tools.map(t => ({ name: t.name, description: t.description })),
        },
      };
    } catch (err: any) {
      return {
        result: {
          status: 'error' as const,
          message: `Holded probe failed: ${err?.message ?? err}`,
        },
      };
    }
  })
  .addEdge(START, 'register-server')
  .addEdge('register-server', 'verify')
  .addEdge('verify', END);

export async function invokeConnect(
  tenantId: TenantId,
  apiKey: string,
): Promise<{ status: 'connected' | 'error'; tools?: Array<{ name: string; description?: string }>; message?: string }> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: HOLDED_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, apiKey },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}

// ---------------------------------------------------------------------------
// SUMMARIZE CASHFLOW — callable subgraph for the cashflow domain agent
// ---------------------------------------------------------------------------

const SummarizeCashflowState = Annotation.Root({
  tenantId:        Annotation<TenantId>,
  windowDays:      Annotation<number>({ default: () => 7, reducer: (_, v) => v }),
  invoicesRaw:     Annotation<unknown[]>({ default: () => [], reducer: (_, v) => v }),
  purchasesRaw:    Annotation<unknown[]>({ default: () => [], reducer: (_, v) => v }),
  canonical:       Annotation<CanonicalTransaction[]>({ default: () => [], reducer: (_, v) => v }),
  summary:         Annotation<{
    incomeCents:    number;
    expenseCents:   number;
    netCents:       number;
    invoiceCount:   number;
    purchaseCount:  number;
  } | null>({ default: () => null, reducer: (_, v) => v }),
  needsReauth:     Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
});

const summarizeCashflowBuilder = new StateGraph(SummarizeCashflowState)
  .addNode('fetch', async (state) => {
    const since = Math.floor(Date.now() / 1000) - state.windowDays * 86400;
    try {
      const [invRaw, purRaw] = await Promise.all([
        callToolForTenant(state.tenantId, HOLDED_MCP_SERVER_NAME, 'list_invoices', { limit: 100, since }),
        callToolForTenant(state.tenantId, HOLDED_MCP_SERVER_NAME, 'list_purchases', { limit: 100, since }),
      ]);
      return {
        invoicesRaw:  extractDocsFromMcpResult(invRaw),
        purchasesRaw: extractDocsFromMcpResult(purRaw),
      };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (/401|unauthor/i.test(msg)) return { needsReauth: true };
      throw err;
    }
  })
  .addNode('canonicalize', async (state) => {
    const inv = state.invoicesRaw
      .map((r) => projectHoldedDocToCanonical(r, 'invoice'))
      .filter((c): c is CanonicalTransaction => c !== null);
    const pur = state.purchasesRaw
      .map((r) => projectHoldedDocToCanonical(r, 'purchase'))
      .filter((c): c is CanonicalTransaction => c !== null);
    return { canonical: [...inv, ...pur] };
  })
  .addNode('persist', async (state) => {
    if (state.canonical.length === 0) return {};
    const r = await persistFinanceTransactions({
      tenantId:     state.tenantId,
      transactions: state.canonical,
    });
    console.log(`[holded-agent] persisted: ${r.transactionsWritten} txns, ${r.partiesUpserted} parties, ${r.edgesWritten} edges`);
    return {};
  })
  .addNode('aggregate', async (state) => {
    // CanonicalTransaction (finance.ts) uses debit/credit semantics.
    // For Holded: invoice = credit-side (income), bill = debit-side (expense).
    let income = 0, expense = 0, invCount = 0, purCount = 0;
    for (const t of state.canonical) {
      if (t.type === 'invoice')                            { income  += t.credit; invCount += 1; }
      if (t.type === 'bill' || t.type === 'bill_payment')  { expense += t.debit;  purCount += 1; }
    }
    return {
      summary: {
        incomeCents:   income,
        expenseCents:  expense,
        netCents:      income - expense,
        invoiceCount:  invCount,
        purchaseCount: purCount,
      },
    };
  })
  .addEdge(START, 'fetch')
  .addConditionalEdges('fetch', (s) => (s.needsReauth ? END : 'canonicalize'))
  .addEdge('canonicalize', 'persist')
  .addEdge('persist', 'aggregate')
  .addEdge('aggregate', END);

export async function invokeSummarizeCashflow(
  tenantId: TenantId,
  windowDays: number = 7,
): Promise<{
  summary: { incomeCents: number; expenseCents: number; netCents: number; invoiceCount: number; purchaseCount: number } | null;
  canonical: CanonicalTransaction[];
  needsReauth: boolean;
}> {
  const compiled = await compileFor(tenantId, summarizeCashflowBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: HOLDED_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, windowDays },
  });
  const final = result as {
    summary: { incomeCents: number; expenseCents: number; netCents: number; invoiceCount: number; purchaseCount: number } | null;
    canonical: CanonicalTransaction[];
    needsReauth: boolean;
  };
  return {
    summary:     final.summary     ?? null,
    canonical:   final.canonical   ?? [],
    needsReauth: final.needsReauth ?? false,
  };
}

// ---------------------------------------------------------------------------
// REFRESH — scheduled sync
// ---------------------------------------------------------------------------

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const r = await invokeSummarizeCashflow(tenantId, 7);
  if (r.needsReauth) {
    console.warn(`[holded-agent] refresh: needs reauth for tenant ${tenantId}`);
  } else {
    console.log(`[holded-agent] refresh: persisted ${r.canonical.length} transactions for tenant ${tenantId} (income=€${(r.summary?.incomeCents ?? 0) / 100}, expense=€${(r.summary?.expenseCents ?? 0) / 100})`);
  }
  return { count: r.canonical.length, needsReauth: r.needsReauth };
}

// ---------------------------------------------------------------------------
// CERT — optional Spanish digital certificate (PKCS#12)
// ---------------------------------------------------------------------------
//
// Holded gains additional capabilities when the user uploads their FNMT-RCM /
// CERES PKCS#12 cert: cert_status today; Verifactu invoice signing / AEAT
// modelo submission / DEHU notifications planned (see project memory:
// project_cao_holded_cert).
//
// The cert is stored encrypted in the tenant's integration_credentials and
// re-rendered into the mcporter.json env block on each attach/clear so the
// next mcp-holded stdio spawn picks it up.

interface HoldedCertResult {
  status:    'attached' | 'cleared' | 'error';
  metadata?: CertMetadata;
  message?:  string;
}

/**
 * Attach a digital cert to an already-connected Holded integration.
 *
 * Validates the PKCS#12 + passphrase before persisting (parsing failures,
 * wrong passphrase, expired cert, or no-private-key bundles all reject).
 * On success, rewrites the tenant's mcporter.json so the next mcp-holded
 * spawn picks up HOLDED_CERT_PFX_BASE64 + HOLDED_CERT_PASSPHRASE in env.
 */
export async function invokeAttachCert(
  tenantId:   TenantId,
  apiKey:     string,
  pfxBase64:  string,
  passphrase: string,
): Promise<HoldedCertResult> {
  let metadata: CertMetadata;
  try {
    metadata = await saveHoldedCert(tenantId, pfxBase64, passphrase);
  } catch (err: any) {
    return { status: 'error', message: err?.message ?? String(err) };
  }
  // Re-render the mcporter.json with the new cert env now that storage is updated.
  const cmd = holdedMcpStdioCommand();
  const env = await buildMcpHoldedEnv(tenantId, apiKey);
  await upsertTenantMcpServer(tenantId, HOLDED_MCP_SERVER_NAME, {
    command: cmd.command,
    args:    cmd.args,
    transport: 'stdio',
    env,
  });
  console.log(`[holded-agent] cert attached for tenant ${tenantId}: ${metadata.subject} (expires ${metadata.validTo}, ${metadata.daysUntilExpiry}d remaining)`);
  return { status: 'attached', metadata };
}

/**
 * Clear the digital cert. Holded stays connected for non-cert (apikey) ops.
 */
export async function invokeClearCert(
  tenantId: TenantId,
  apiKey:   string,
): Promise<HoldedCertResult> {
  await clearHoldedCert(tenantId);
  // Re-render mcporter.json without the cert env block.
  const cmd = holdedMcpStdioCommand();
  const env = await buildMcpHoldedEnv(tenantId, apiKey);
  await upsertTenantMcpServer(tenantId, HOLDED_MCP_SERVER_NAME, {
    command: cmd.command,
    args:    cmd.args,
    transport: 'stdio',
    env,
  });
  console.log(`[holded-agent] cert cleared for tenant ${tenantId}`);
  return { status: 'cleared' };
}

// ---------------------------------------------------------------------------
// DISCONNECT
// ---------------------------------------------------------------------------

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, HOLDED_MCP_SERVER_NAME);
  // Soft-remove the user-facing chat agent so getAgentList() filters
  // it out of the sidebar. Critical id distinction:
  //   • HOLDED_AGENT_ID ('holded-agent') is the LangGraph CHECKPOINT id
  //     used by invokeAgent for the connect graph — internal plumbing.
  //   • 'holded' is the AGENT_CONFIGS row id the provisioner writes
  //     for the sidebar entry. THIS is what we need to deactivate.
  // Earlier code passed HOLDED_AGENT_ID, which never matched any
  // agent_configs row, leaving the sidebar entry stuck after disconnect.
  await deactivateAgentConfig(tenantId, 'holded');
  // Cert lives in integration_credentials; deleteCredentials in server.ts
  // covers it on the DELETE /api/integrations/holded path.
  console.log(`[holded-agent] disconnected for tenant ${tenantId}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function projectHoldedDocToCanonical(
  raw: any,
  docType: 'invoice' | 'purchase',
): CanonicalTransaction | null {
  if (!raw || typeof raw !== 'object') return null;
  // Holded doc shape: { id, date, total, currency, status, contact, contactName, ... }
  const id = String(raw.id ?? raw.documentId ?? '');
  if (!id) return null;
  const dateUnix = Number(raw.date ?? raw.docDate ?? 0);
  const date = new Date(dateUnix * 1000);
  const cents = Math.round(Math.abs(Number(raw.total ?? 0)) * 100);
  const partyId = typeof raw.contact === 'string'   ? raw.contact
               : typeof raw.contactId === 'string'  ? raw.contactId
               : null;
  const partyName = typeof raw.contactName === 'string' ? raw.contactName : null;
  // Map Holded document type → finance.ts TransactionType.
  // Sales invoice → income (credit revenue, debit AR). We collapse to the
  // simpler "amount-with-direction" view; full double-entry ledgers come in
  // Phase 4 when we model accounts proper.
  const txnType: CanonicalTransaction['type'] = docType === 'invoice' ? 'invoice' : 'bill';
  // Holded doesn't expose a chart-of-accounts dimension on documents;
  // synthesise a stable accountId so primitives can group/aggregate.
  const accountId   = docType === 'invoice' ? 'holded:revenue' : 'holded:expenses';
  const accountName = docType === 'invoice' ? 'Revenue (Holded)' : 'Expenses (Holded)';

  return {
    transactionId:   `holded:${docType}:${id}`,
    source:          'holded',
    type:            txnType,
    date,
    postingDate:     null,
    period:          null,
    amount:          cents,
    debit:           docType === 'invoice' ? 0     : cents,
    credit:          docType === 'invoice' ? cents : 0,
    currency:        String(raw.currency ?? 'EUR').toUpperCase(),
    accountId,
    accountName,
    accountCode:     null,
    offsetAccountId: null,
    reference:       typeof raw.docNumber === 'string' ? raw.docNumber : null,
    description:     typeof raw.notes      === 'string' ? raw.notes     : null,
    memo:            null,
    partyId,
    partyName,
    partyType:       docType === 'invoice' ? 'customer' : 'vendor',
  };
}

function extractDocsFromMcpResult(result: any): unknown[] {
  if (!result) return [];
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text);
          if (Array.isArray(parsed)) return parsed;
          if (Array.isArray(parsed?.data)) return parsed.data;
          // Holded sometimes returns the array directly under a doc-type key
          for (const k of ['invoices', 'purchases', 'documents']) {
            if (Array.isArray(parsed?.[k])) return parsed[k];
          }
        } catch {/* ignore */}
      }
    }
  }
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.data)) return result.data;
  return [];
}
