/**
 * thread_id — the structural tenancy boundary for LangGraph state.
 *
 * Format:  tenant:<tenantId>:agent:<agentId>:thread:<threadId>
 *
 * The `tenant:<id>:` prefix is load-bearing. The MongoDBSaver checkpointer
 * queries by `thread_id`, so a misconstructed prefix would either fail to
 * find state (safe) or — only if attacker-controlled — read another
 * tenant's state. By demanding branded types as inputs, this builder makes
 * it structurally impossible to construct a thread_id from caller-supplied
 * strings.
 *
 * See: docs/architecture/bricks/data-model-multitenancy.md
 *      §"LangGraph thread_id contract"
 */

import type { TenantId, AgentId, ThreadId } from '../types/branded.js';
import { tenantIdFromInternal, agentId as makeAgentId, threadId as makeThreadId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export interface ThreadIdParts {
  tenantId: TenantId;
  agentId:  AgentId;
  threadId: ThreadId;
}

/**
 * Build the LangGraph thread_id string from typed parts. The only way to get
 * the typed parts is through the branded-type constructors, which in turn
 * only accept session-derived or internally-controlled input.
 */
export function buildThreadId(parts: ThreadIdParts): string {
  return `tenant:${parts.tenantId}:agent:${parts.agentId}:thread:${parts.threadId}`;
}

// ---------------------------------------------------------------------------
// Parser — for audit and incident-response tools
// ---------------------------------------------------------------------------

const THREAD_ID_RE = /^tenant:([0-9a-f-]{36}):agent:([a-z][a-z0-9-]{1,63}):thread:([0-9a-f-]{36})$/i;

/**
 * Parse a thread_id back into its components. Returns null if malformed.
 * Used by audit scripts and the admin tooling, never by hot-path code
 * (which always builds, never parses).
 */
export function parseThreadId(threadIdStr: string): ThreadIdParts | null {
  const m = threadIdStr.match(THREAD_ID_RE);
  if (!m) return null;
  try {
    return {
      tenantId: tenantIdFromInternal(m[1]),
      agentId:  makeAgentId(m[2]),
      threadId: makeThreadId(m[3]),
    };
  } catch {
    return null;
  }
}

/**
 * Extract just the tenantId from a thread_id string. Returns null if the
 * thread_id is malformed. Used by the dispatcher to enforce that envelope
 * tenantId matches the thread_id's tenant prefix (defence-in-depth).
 */
export function tenantIdFromThreadId(threadIdStr: string): TenantId | null {
  const parts = parseThreadId(threadIdStr);
  return parts?.tenantId ?? null;
}
