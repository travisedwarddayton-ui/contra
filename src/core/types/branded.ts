/**
 * Branded primitive types — load-bearing for tenant isolation (AP-02).
 *
 * A "branded" type is a string at runtime but carries a unique compile-time
 * tag. TypeScript will refuse to assign an arbitrary `string` to a `TenantId`
 * without going through the explicit constructor. This makes it structurally
 * impossible to:
 *
 *   - Pass a `tenantId` field from a request body straight into a DB query
 *   - Use a tool-call result's `tenantId` (which would be attacker-controlled)
 *     as the tenancy boundary inside an agent
 *   - Confuse a `tenantId` for an `agentId` or `threadId`
 *
 * Construction is deliberately verbose. The ONLY supported construction
 * sites are:
 *
 *   tenantIdFromSession(req)   — reads from req.session.user, server.ts
 *   tenantIdFromInternal(s)    — explicit "I know what I'm doing" — used for
 *                                migrations, audit scripts, and the system
 *                                provisioner. Greppable.
 *
 * See: docs/architecture/bricks/data-model-multitenancy.md §"LangGraph thread_id contract"
 */

declare const tenantIdBrand: unique symbol;
declare const agentIdBrand: unique symbol;
declare const threadIdBrand: unique symbol;

export type TenantId = string & { readonly [tenantIdBrand]: true };
export type AgentId  = string & { readonly [agentIdBrand]: true };
export type ThreadId = string & { readonly [threadIdBrand]: true };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// TenantId construction
// ---------------------------------------------------------------------------

export class TenantIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantIdError';
  }
}

/**
 * Validate-and-brand a string as a TenantId. Throws if the value isn't a
 * UUID v4 shape. Used internally by the session reader and the audit script.
 *
 * Do NOT call this from request handlers with caller-supplied data — go
 * through `tenantIdFromSession` instead, which guarantees the source is the
 * authenticated session.
 */
export function tenantIdFromInternal(value: string): TenantId {
  if (typeof value !== 'string') throw new TenantIdError('tenantId must be a string');
  if (!UUID_RE.test(value)) throw new TenantIdError(`tenantId is not a valid UUID: ${value.slice(0, 16)}…`);
  return value as TenantId;
}

/**
 * Read tenantId from an Express session. The ONLY allowed source for tenantId
 * inside request handlers. Fails closed if the session has no user.
 */
export function tenantIdFromSession(req: { session?: { user?: { tenantId?: string } } }): TenantId {
  const v = req.session?.user?.tenantId;
  if (!v) throw new TenantIdError('No authenticated session — cannot derive tenantId');
  return tenantIdFromInternal(v);
}

// ---------------------------------------------------------------------------
// AgentId construction
// ---------------------------------------------------------------------------

const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;

export class AgentIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentIdError';
  }
}

/**
 * Validate-and-brand an agent identifier. AgentIds come from Contra's own
 * code (e.g. `'stripe-agent'`, `'cashflow'`) — they are NEVER user-supplied,
 * so we treat them as compile-time constants validated at the boundary.
 */
export function agentId(value: string): AgentId {
  if (!AGENT_ID_RE.test(value)) throw new AgentIdError(`Invalid agentId: ${value}`);
  return value as AgentId;
}

// ---------------------------------------------------------------------------
// ThreadId construction
// ---------------------------------------------------------------------------

export class ThreadIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ThreadIdError';
  }
}

/**
 * Generate or wrap a per-thread identifier. Thread IDs are uuid-v4-shaped;
 * either pass an existing uuid (resuming a thread) or construct a new one
 * via `crypto.randomUUID()` and pass it in.
 */
export function threadId(value: string): ThreadId {
  if (typeof value !== 'string') throw new ThreadIdError('threadId must be a string');
  if (!UUID_RE.test(value)) throw new ThreadIdError(`threadId is not a valid UUID: ${value.slice(0, 16)}…`);
  return value as ThreadId;
}
