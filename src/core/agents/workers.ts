/**
 * BullMQ worker bootstrap — wires queue handlers to LangGraph agents.
 *
 * When a job lands on tenant `T`'s `refresh` queue with payload
 * `{ agentId: 'stripe-agent', workflow: 'refresh' }`, the worker resolves
 * the right agent module and calls its `invokeRefresh(tenantId)`.
 *
 * Strategy: workers are registered per-tenant lazily, on first job enqueue
 * for that tenant. `registerWorker` is idempotent (pooled in queue/index),
 * so calling it on every enqueue is cheap.
 *
 * In v1 we register workers for the standard queues (refresh, reauth,
 * delivery) with a single dispatch table.
 */

import { registerWorker, QUEUE_REFRESH, QUEUE_REAUTH, type BaseJobPayload } from '../queue/index.js';
import { tenantIdFromInternal, type TenantId } from '../types/branded.js';
import * as stripeAgent  from '../../agents/stripe/graph.js';
import * as holdedAgent  from '../../agents/holded/graph.js';
import * as gmailAgent   from '../../agents/gmail/graph.js';
import * as outlookAgent from '../../agents/outlook/graph.js';
import * as toastAgent   from '../../agents/toast/graph.js';
import * as gcalAgent    from '../../agents/google-calendar/graph.js';
import * as gdriveAgent  from '../../agents/google-drive/graph.js';

// ---------------------------------------------------------------------------
// Agent dispatch table — single source of truth for "which module owns which agentId"
// ---------------------------------------------------------------------------

interface AgentModule {
  invokeRefresh?: (tenantId: TenantId) => Promise<unknown>;
  invokeReauth?:  (tenantId: TenantId) => Promise<unknown>;
}

const AGENT_MODULES: Record<string, AgentModule> = {
  'stripe-agent':  stripeAgent,
  'holded-agent':  holdedAgent,
  'gmail-agent':   gmailAgent,
  'outlook-agent': outlookAgent,
  'toast-agent':   toastAgent,
  'gcal-agent':    gcalAgent,
  'gdrive-agent':  gdriveAgent,
};

function getAgentModule(agentId: string): AgentModule | null {
  return AGENT_MODULES[agentId] ?? null;
}

// ---------------------------------------------------------------------------
// Worker handlers
// ---------------------------------------------------------------------------

async function refreshHandler(payload: BaseJobPayload): Promise<unknown> {
  const mod = getAgentModule(payload.agentId);
  if (!mod || !mod.invokeRefresh) {
    throw new Error(`No invokeRefresh handler for agentId=${payload.agentId}`);
  }
  return mod.invokeRefresh(payload.tenantId);
}

async function reauthHandler(payload: BaseJobPayload): Promise<unknown> {
  const mod = getAgentModule(payload.agentId);
  if (!mod || !mod.invokeReauth) {
    // Reauth is optional per agent; treat absence as no-op.
    console.warn(`[workers] No invokeReauth handler for agentId=${payload.agentId} (treating as no-op)`);
    return null;
  }
  return mod.invokeReauth(payload.tenantId);
}

// ---------------------------------------------------------------------------
// Per-tenant bootstrap
// ---------------------------------------------------------------------------

/**
 * Register the standard queue workers for one tenant. Idempotent — safe to
 * call on tenant create AND on every startup pass through ensureAllTenantsInitialized.
 */
export function registerTenantWorkers(tenantId: TenantId): void {
  registerWorker(tenantId, QUEUE_REFRESH, refreshHandler);
  registerWorker(tenantId, QUEUE_REAUTH,  reauthHandler);
  // Delivery queue handler is added in Phase 2 (alongside OpenClaw channel work).
}

/**
 * Bootstrap workers for every existing tenant. Called once at server startup,
 * after `ensureAllTenantsInitialized`.
 */
export async function bootstrapAllTenantWorkers(personsCol: () => Promise<{
  find: (q: object, p?: object) => { toArray: () => Promise<Array<{ tenantId?: string }>> };
}>): Promise<number> {
  const col = await personsCol();
  const tenants = await col.find({}, { projection: { tenantId: 1 } }).toArray();
  let n = 0;
  for (const t of tenants) {
    if (!t.tenantId) continue;
    try {
      registerTenantWorkers(tenantIdFromInternal(t.tenantId));
      n += 1;
    } catch (err: any) {
      console.error(`[workers] failed to register for tenant ${t.tenantId}:`, err?.message);
    }
  }
  console.log(`[workers] Registered queue workers for ${n} tenant(s).`);
  return n;
}
