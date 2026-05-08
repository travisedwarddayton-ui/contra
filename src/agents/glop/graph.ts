/**
 * glop-agent — Spanish hospitality TPV (point-of-sale) integration.
 *
 * Mirrors the holded-agent shape (apikey path) since Glop also uses a
 * static credential pair (Client ID + Secret Key) issued via partner
 * registration at soporte@glop.es. There is no OAuth user-authorize
 * step — the credentials authorise our backend to call the Glop REST
 * API on behalf of the merchant who owns the tenancy.
 *
 *   connect              — register the self-hosted mcp-glop stdio server
 *                          in tenant's mcporter.json with the credentials
 *                          plumbed through as env vars.
 *   refresh              — scheduled sync (15 min): list_tickets +
 *                          list_products via mcporter, normalise into the
 *                          tenant's POS surface. Wired in once the official
 *                          Glop API spec is in hand (currently stubbed —
 *                          see src/mcp-servers/glop/server.ts header).
 *
 * Confirmed entities in the Glop API (per apidoc.glop.es sidebar):
 *   Ticket, Product, Customer, Terminal, TerminalGroup, StatusRoom,
 *   Webhook, Escandallo. Pagination is its own doc page ("Paginación").
 *
 * Staff hours / shifts are NOT exposed by Glop's REST API. The agent
 * derives employee productivity from Ticket.employee_id aggregates —
 * see employee_productivity tool in mcp-glop.
 *
 * Per ADR 0001 rev-4, the MCP server (src/mcp-servers/glop/server.ts)
 * is structured to be extractable to a standalone npm package — no
 * imports from Contra-specific modules.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  listToolsForTenant,
  upsertTenantMcpServer,
} from '../../core/agents/mcp.js';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const GLOP_AGENT_ID         = makeAgentId('glop-agent');
export const GLOP_MCP_SERVER_NAME  = 'glop';

/**
 * Path to the compiled mcp-glop stdio entry. Same dev/prod split as
 * mcp-holded — env override for tsx dev mode, dist/ for the docker
 * production image.
 */
function glopMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.GLOP_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.GLOP_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/glop/server.js')] };
}

// ---------------------------------------------------------------------------
// CONNECT — register stdio MCP server with the tenant's Glop credentials
// ---------------------------------------------------------------------------

export interface GlopConnectInput {
  tenantId:     TenantId;
  clientId:     string;
  clientSecret: string;
}

const ConnectState = Annotation.Root({
  tenantId:     Annotation<TenantId>,
  clientId:     Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  clientSecret: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  result:       Annotation<{
    status: 'connected' | 'error';
    tools?: Array<{ name: string; description?: string }>;
    message?: string;
  } | null>({
    default: () => null,
    reducer: (_, v) => v,
  }),
});

const connectGraphBuilder = new StateGraph(ConnectState)
  .addNode('register-server', async (state) => {
    if (!state.clientId || !state.clientSecret) {
      return { result: { status: 'error' as const, message: 'Glop requires both Client ID and Client Secret.' } };
    }
    const cmd = glopMcpStdioCommand();
    await upsertTenantMcpServer(state.tenantId, GLOP_MCP_SERVER_NAME, {
      command: cmd.command,
      args:    cmd.args,
      transport: 'stdio',
      env: {
        GLOP_CLIENT_ID:     state.clientId,
        GLOP_CLIENT_SECRET: state.clientSecret,
      },
    });
    return {};
  })
  .addNode('verify', async (state) => {
    if (state.result?.status === 'error') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, GLOP_MCP_SERVER_NAME);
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
          message: `Glop probe failed: ${err?.message ?? err}`,
        },
      };
    }
  })
  .addEdge(START, 'register-server')
  .addEdge('register-server', 'verify')
  .addEdge('verify', END);

export async function invokeConnect(
  tenantId: TenantId,
  clientId: string,
  clientSecret: string,
): Promise<{ status: 'connected' | 'error'; tools?: Array<{ name: string; description?: string }>; message?: string }> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: GLOP_AGENT_ID,
    graph:   compiled,
    input:   { tenantId, clientId, clientSecret },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}
