/**
 * Integration-agent base — common types and helpers.
 *
 * Every integration agent (stripe-agent, holded-agent, …) is a module that
 * exports four named StateGraphs:
 *
 *   connectGraph        — interactive: kick off OAuth/apikey flow, return URL or success
 *   refreshGraph        — scheduled: pull recent data, canonicalize, write to per-tenant Mongo
 *   reauthGraph         — event-driven: token expired, prompt user to reconnect
 *   <queryGraph(s)>     — callable: e.g. summarizeCharges, listInvoices — returns canonical
 *
 * Every graph compiles to use the per-tenant MongoDBSaver via `compileFor`,
 * runs under a `thread_id` built by `buildThreadId`, and has tenantId in its
 * state object as a structurally typed branded value.
 *
 * Domain agents (cashflow, supplier-billing, …) re-use the same pattern but
 * have no MCP tools of their own; they invoke integration-agent subgraphs.
 */

import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import { getMongoClient, tenantDbName } from '../db/mongo.js';
import { buildThreadId } from './thread-id.js';
import {
  threadId as makeThreadId,
  type TenantId,
  type AgentId,
} from '../types/branded.js';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Connect-flow result — what every integration agent's connectGraph returns
// ---------------------------------------------------------------------------

export type ConnectResult =
  | {
      status: 'oauth-required';
      /** URL to redirect the user's browser to. */
      authUrl: string;
      /** Stored so the callback handler knows what to resume. */
      stateToken: string;
    }
  | {
      status: 'connected';
      /** Tools the agent now has access to (name + description). */
      tools: Array<{ name: string; description?: string }>;
    }
  | {
      status: 'error';
      message: string;
    };

// ---------------------------------------------------------------------------
// Per-tenant compilation
// ---------------------------------------------------------------------------

/**
 * Compile a StateGraph with a checkpointer scoped to the tenant's per-tenant
 * Mongo database. This is the load-bearing isolation point; the checkpointer
 * cannot write to the wrong tenant's DB because dbName is fixed at compile.
 *
 * Use this from EVERY integration agent's invoke wrapper.
 *
 * Note: LangGraph's `StateGraph` and `CompiledStateGraph` carry too many
 * generic parameters (state shape, channels, input/output types, transformers)
 * to constrain meaningfully through a generic helper. We type the surface
 * with `any` here and rely on each agent module's own typed wrappers
 * (e.g. `invokeConnect`, `invokeSummarizeCharges`) to expose the typed API.
 */
export async function compileFor(tenantId: TenantId, graph: any): Promise<any> {
  const client = await getMongoClient();
  const checkpointer = new MongoDBSaver({
    client,
    dbName: tenantDbName(tenantId),
    checkpointCollectionName: 'langgraph_checkpoints',
    checkpointWritesCollectionName: 'langgraph_writes',
  });
  return graph.compile({ checkpointer });
}

/**
 * Standard invocation wrapper. Builds a fresh `thread_id` for one-shot
 * runs; for resumed runs (reauth or `interrupt` continuation) callers
 * should provide the existing thread id.
 */
export async function invokeAgent(opts: {
  tenantId:    TenantId;
  agentId:     AgentId;
  graph:       any;        // CompiledStateGraph — see compileFor note above
  input:       Record<string, unknown>;
  /** Optional — pass to resume an existing thread (reauth / human-in-the-loop). */
  threadIdStr?: string;
}): Promise<{ thread_id: string; result: unknown }> {
  const thread_id = opts.threadIdStr ?? buildThreadId({
    tenantId: opts.tenantId,
    agentId:  opts.agentId,
    threadId: makeThreadId(randomUUID()),
  });
  const result = await opts.graph.invoke(opts.input, {
    configurable: { thread_id },
  });
  return { thread_id, result };
}

// ---------------------------------------------------------------------------
// Re-exports — single import surface for agent modules
// ---------------------------------------------------------------------------

export { buildThreadId } from './thread-id.js';
export {
  agentId as makeAgentId,
  threadId as makeThreadId,
  tenantIdFromInternal,
  type TenantId,
  type AgentId,
  type ThreadId,
} from '../types/branded.js';
