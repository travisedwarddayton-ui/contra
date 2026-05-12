/**
 * TurboTax connect / disconnect agent.
 *
 * Unlike Holded (which registers an MCP server that calls a real REST
 * API on every read), the TurboTax MCP server reads from the per-tenant
 * Mongo `tax_returns` collection that the agentic-login LangGraph
 * populated. So `invokeConnect` just:
 *   - registers the MCP stdio server with the tenant id baked in
 *   - flips the sidebar agent active
 *
 * `invokeDisconnect` mirrors Holded's: drop the MCP server entry,
 * deactivate the agent_configs row so the sidebar drops the TurboTax
 * entry. Persisted tax data in `tax_returns` is left intact (the user
 * can re-connect later without re-scraping) — same posture as Holded's
 * disconnect path which leaves transaction history alone.
 */

import path from 'node:path';
import {
  upsertTenantMcpServer,
  removeTenantMcpServer,
} from '../../core/agents/mcp.js';
import { deactivateAgentConfig } from '../registry.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const TURBOTAX_AGENT_ID         = makeAgentId('turbotax-agent');
export const TURBOTAX_MCP_SERVER_NAME  = 'turbotax';

/**
 * Resolve the on-disk path to the compiled mcp-turbotax server. Mirror
 * of holdedMcpStdioCommand: in dev (tsx) use the source .ts via the
 * override env var; in production use the compiled .js under dist/.
 */
function turbotaxMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.TURBOTAX_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.TURBOTAX_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/turbotax/server.js')] };
}

// ---------------------------------------------------------------------------
// CONNECT
// ---------------------------------------------------------------------------

export async function invokeConnect(
  tenantId: TenantId,
): Promise<{ status: 'connected' | 'error'; message?: string }> {
  try {
    const { command, args } = turbotaxMcpStdioCommand();
    await upsertTenantMcpServer(tenantId, TURBOTAX_MCP_SERVER_NAME, {
      command,
      args,
      // MONGO_URI gives the MCP server enough to read tax_returns
      // directly; TENANT_ID scopes every query. No external API token
      // because TurboTax has no API to call.
      env: {
        MONGO_URI: process.env.MONGO_URI ?? 'mongodb://mongo:27017/contra',
        TENANT_ID: tenantId,
      },
    });
    console.log(`[turbotax-agent] connected for tenant ${tenantId} (MCP=${TURBOTAX_MCP_SERVER_NAME})`);
    return { status: 'connected' };
  } catch (err: any) {
    return { status: 'error', message: err?.message ?? String(err) };
  }
}

// ---------------------------------------------------------------------------
// DISCONNECT
// ---------------------------------------------------------------------------

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, TURBOTAX_MCP_SERVER_NAME);
  // Drop the sidebar agent. agentId here is 'turbotax' (the
  // user-facing chat agent id from the provisioner template), NOT
  // TURBOTAX_AGENT_ID ('turbotax-agent', which is the langgraph
  // checkpoint id). Same trap that bit the Holded disconnect.
  await deactivateAgentConfig(tenantId, 'turbotax');
  // Scraped data in `tax_returns` is intentionally NOT deleted on
  // disconnect — matches Holded posture (historical data survives so a
  // re-connect doesn't lose history). If the user wants a true wipe,
  // that becomes a separate "purge tax data" affordance.
  console.log(`[turbotax-agent] disconnected for tenant ${tenantId}`);
}
