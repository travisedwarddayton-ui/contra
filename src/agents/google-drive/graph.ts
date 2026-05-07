/**
 * gdrive-agent — Google Drive integration agent.
 *
 * Mirrors gcal-agent: leverages the tenant's existing Google OAuth (extended
 * with the drive.readonly scope via /auth/google?mode=add-google-service&service=drive),
 * then registers mcp-google-drive in mcporter.json with the fresh token in
 * env. Once registered, the chat agent's MCP-tool auto-discovery
 * (src/agents/mcp-tools.ts) makes Drive tools (`google_drive__list_files`,
 * `google_drive__search_files`, …) callable from chat without any further
 * wiring.
 *
 * Subgraphs:
 *   connect     — refresh token, register mcp-google-drive stdio
 *   refresh     — token-refresh only (Drive content syncs are deferred —
 *                 chat-time is where Drive shines)
 *   disconnect  — remove mcp-google-drive from mcporter.json
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import path from 'node:path';
import {
  listToolsForTenant,
  removeTenantMcpServer,
  readTenantMcporterConfig,
  writeTenantMcporterConfig,
} from '../../core/agents/mcp.js';
import { compileFor, invokeAgent } from '../../core/agents/base.js';
import {
  agentId as makeAgentId,
  type TenantId,
} from '../../core/types/branded.js';
import { listAccountsByTenant } from '../../core/email-accounts.js';
import { getValidAccessToken } from '../../core/oauth-refresh.js';

export const GDRIVE_AGENT_ID        = makeAgentId('gdrive-agent');
export const GDRIVE_MCP_SERVER_NAME = 'google_drive';

function gdriveMcpStdioCommand(): { command: string; args: string[] } {
  if (process.env.GDRIVE_MCP_COMMAND_PATH) {
    return { command: 'node', args: [process.env.GDRIVE_MCP_COMMAND_PATH] };
  }
  return { command: 'node', args: [path.resolve('dist/mcp-servers/google-drive/server.js')] };
}

// ---------------------------------------------------------------------------
// Token plumbing
// ---------------------------------------------------------------------------

/**
 * Pick the tenant's primary Google account. Drive shares the Gmail
 * EmailAccount + OAuthToken pair (Google's OAuth is per-user, scope-grouped).
 */
async function pickPrimaryGoogleAccountId(tenantId: TenantId): Promise<string | null> {
  const accounts = await listAccountsByTenant(tenantId);
  const gmail = accounts.find(a => a.provider === 'gmail' && a.isConnected && !a.needsReauth);
  return gmail?.accountId ?? null;
}

async function ensureFreshTokenInMcpConfig(tenantId: TenantId): Promise<{ ok: true; accountId: string } | { ok: false; reason: string }> {
  const accountId = await pickPrimaryGoogleAccountId(tenantId);
  if (!accountId) return { ok: false, reason: 'No connected Google account for tenant — sign in via /auth/google or add a Gmail inbox first.' };

  let token: string;
  try {
    token = await getValidAccessToken(tenantId, accountId);
  } catch (err: any) {
    return { ok: false, reason: `Google token refresh failed: ${err?.message ?? err}` };
  }

  const cmd = gdriveMcpStdioCommand();
  const cfg = await readTenantMcporterConfig(tenantId);
  cfg.mcpServers[GDRIVE_MCP_SERVER_NAME] = {
    command: cmd.command,
    args:    cmd.args,
    transport: 'stdio',
    env: {
      GDRIVE_ACCESS_TOKEN: token,
    },
  };
  await writeTenantMcporterConfig(tenantId, cfg);
  return { ok: true, accountId };
}

// ===========================================================================
// CONNECT
// ===========================================================================

const ConnectState = Annotation.Root({
  tenantId: Annotation<TenantId>,
  result:   Annotation<{
    status:    'connected' | 'oauth-required' | 'error';
    tools?:    Array<{ name: string; description?: string }>;
    authUrl?:  string;
    accountId?: string;
    message?:  string;
  } | null>({ default: () => null, reducer: (_, v) => v }),
});

const connectGraphBuilder = new StateGraph(ConnectState)
  .addNode('ensure-token', async (state) => {
    const r = await ensureFreshTokenInMcpConfig(state.tenantId);
    if (!r.ok) {
      return {
        result: {
          status:  'oauth-required' as const,
          authUrl: '/auth/google',
          message: r.reason,
        },
      };
    }
    return {
      result: { status: 'connected' as const, accountId: r.accountId },
    };
  })
  .addNode('verify', async (state) => {
    if (state.result?.status !== 'connected') return {};
    try {
      const tools = await listToolsForTenant(state.tenantId, GDRIVE_MCP_SERVER_NAME);
      return {
        result: {
          ...state.result,
          tools: tools.map(t => ({ name: t.name, description: t.description })),
        },
      };
    } catch (err: any) {
      return {
        result: {
          status:  'error' as const,
          message: `Google Drive probe failed: ${err?.message ?? err}`,
        },
      };
    }
  })
  .addEdge(START, 'ensure-token')
  .addEdge('ensure-token', 'verify')
  .addEdge('verify', END);

export async function invokeConnect(tenantId: TenantId): Promise<{
  status:    'connected' | 'oauth-required' | 'error';
  tools?:    Array<{ name: string; description?: string }>;
  authUrl?:  string;
  accountId?: string;
  message?:  string;
}> {
  const compiled = await compileFor(tenantId, connectGraphBuilder);
  const { result } = await invokeAgent({
    tenantId,
    agentId: GDRIVE_AGENT_ID,
    graph:   compiled,
    input:   { tenantId },
  });
  const final = result as { result: any };
  return final.result ?? { status: 'error', message: 'connect graph returned no result' };
}

// ===========================================================================
// REFRESH — refresh the token in mcporter.json so next chat call has a
// valid GDRIVE_ACCESS_TOKEN. No content sync (Drive lookups happen at chat
// time via the MCP tools).
// ===========================================================================

export async function invokeRefresh(tenantId: TenantId): Promise<{ count: number; needsReauth: boolean }> {
  const r = await ensureFreshTokenInMcpConfig(tenantId);
  if (!r.ok) {
    console.warn(`[gdrive-agent] refresh: ${r.reason}`);
    return { count: 0, needsReauth: true };
  }
  return { count: 0, needsReauth: false };
}

// ===========================================================================
// DISCONNECT
// ===========================================================================

export async function invokeDisconnect(tenantId: TenantId): Promise<void> {
  await removeTenantMcpServer(tenantId, GDRIVE_MCP_SERVER_NAME);
  console.log(`[gdrive-agent] disconnected for tenant ${tenantId}`);
}
