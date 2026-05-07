/**
 * MCP-tool auto-discovery for the chat agent.
 *
 * Every integration that ships an MCP server (mcp-gmail, mcp-toast,
 * mcp-holded, mcp-google-calendar, mcp-google-drive, …) registers itself
 * in the tenant's mcporter.json on connect. This module lists those
 * servers, calls listToolsForTenant on each, and converts their MCP-format
 * tool definitions into the Anthropic `Tool` shape the chat runtime
 * already understands.
 *
 * Net effect: a new integration with an MCP server is automatically
 * queryable from chat the moment the user connects it. No edits to
 * agents/tools.ts, no edits to the chat loop. The MCP server IS the
 * tool surface.
 *
 * Naming: discovered tools are namespaced as `<server>__<tool>` (e.g.
 * `gmail__search_messages`, `google_drive__list_files`) so they don't
 * collide with hand-coded tools in agents/tools.ts. The chat loop's
 * dispatcher (agents/loop.ts) routes calls back to callToolForTenant
 * by parsing this prefix.
 */

import type { Tool } from '../core/types.js';
import {
  readTenantMcporterConfig,
  listToolsForTenant,
} from '../core/agents/mcp.js';
import type { TenantId } from '../core/types/branded.js';

/** Separator used in `<server>__<tool>` namespaced tool names. */
export const MCP_TOOL_SEP = '__';

/**
 * Parse a chat-side tool name into { server, tool } if it looks like an
 * MCP-discovered tool, else return null. Used by the chat loop to decide
 * whether to dispatch via callToolForTenant or fall through to the
 * hand-coded executeTool.
 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const idx = name.indexOf(MCP_TOOL_SEP);
  if (idx <= 0 || idx >= name.length - MCP_TOOL_SEP.length) return null;
  return {
    server: name.slice(0, idx),
    tool:   name.slice(idx + MCP_TOOL_SEP.length),
  };
}

/**
 * Discover every MCP tool exposed by the tenant's currently-registered
 * MCP servers. Returns Tool[] in the same shape getToolsForIntegrations
 * does, so the chat runtime can merge them transparently.
 *
 * Soft-fails per-server: if one MCP server is misconfigured / can't
 * launch, we skip it and surface the others. The user still gets a
 * working chat agent for everything that does work.
 */
export async function discoverTenantMcpTools(tenantId: TenantId): Promise<Tool[]> {
  const cfg = await readTenantMcporterConfig(tenantId);
  const servers = Object.keys(cfg.mcpServers ?? {});
  if (servers.length === 0) return [];

  const all: Tool[] = [];
  for (const server of servers) {
    let serverTools: Awaited<ReturnType<typeof listToolsForTenant>>;
    try {
      serverTools = await listToolsForTenant(tenantId, server);
    } catch (err: any) {
      console.warn(`[mcp-tools] skipping server '${server}' for tenant ${tenantId}: ${err?.message ?? err}`);
      continue;
    }
    for (const t of serverTools) {
      all.push({
        name:         `${server}${MCP_TOOL_SEP}${t.name}`,
        description:  describeFromMcp(server, t),
        input_schema: normalizeInputSchema(t.inputSchema as any),
      });
    }
  }
  return all;
}

/**
 * Bring the MCP server's tool description into something the chat LLM can
 * use directly. Anthropic's tool-use docs recommend including a short
 * preamble naming the source so the model picks the right tool when
 * multiple integrations expose similar capabilities.
 */
function describeFromMcp(server: string, t: { name: string; description?: string }): string {
  const base = (t.description ?? '').trim();
  const preamble = `[${server}] `;
  if (!base) return `${preamble}${t.name} via the ${server} integration.`;
  if (base.toLowerCase().includes(server.toLowerCase())) return base;
  return `${preamble}${base}`;
}

/**
 * The Anthropic Messages API tool input_schema must be an object with
 * type:'object' + properties. MCP tools sometimes ship a bare {} or a
 * schema with only `type`/`required` and no `properties`. Coerce to a
 * shape the SDK accepts.
 */
function normalizeInputSchema(schema: any): Tool['input_schema'] {
  if (schema && schema.type === 'object' && schema.properties) {
    return {
      type:       'object',
      properties: schema.properties,
      required:   Array.isArray(schema.required) ? schema.required : [],
    };
  }
  // Default: no-arg tool
  return { type: 'object', properties: {}, required: [] };
}
