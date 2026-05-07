/**
 * Per-tenant mcporter runtime — the MCP transport for LangGraph nodes.
 *
 * Every call mcporter makes on behalf of a tenant must use the tenant's
 * config file at `/var/contra/tenants/<tenantId>/mcporter.json`. This is
 * the second leg of tenant isolation (alongside the Mongo per-tenant DB
 * and Redis per-tenant prefix).
 *
 * The runtime is short-lived: created at the start of an MCP-using node,
 * closed at the end. mcporter pools the underlying transport so creating
 * a runtime is cheap; the close ensures we don't leak file descriptors
 * across requests.
 *
 * See: docs/architecture/bricks/data-model-multitenancy.md §"Filesystem layout per tenant"
 */

import { mkdir, access, writeFile, readFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { createRuntime, type Runtime, type ServerToolInfo } from 'mcporter';
import type { TenantId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// Per-tenant config file path
// ---------------------------------------------------------------------------

const TENANT_ROOT = process.env.CONTRA_TENANT_ROOT || '/var/contra/tenants';

export function tenantDir(tenantId: TenantId): string {
  return path.join(TENANT_ROOT, tenantId);
}

export function tenantMcporterConfigPath(tenantId: TenantId): string {
  return path.join(tenantDir(tenantId), 'mcporter.json');
}

/**
 * Ensure the tenant's directory exists with restrictive permissions.
 * Idempotent — safe to call repeatedly.
 */
export async function ensureTenantDir(tenantId: TenantId): Promise<string> {
  const dir = tenantDir(tenantId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Read the tenant's mcporter config (if any). Returns an empty config when
 * the file doesn't exist yet so mcporter sees "no servers" rather than
 * crashing on missing-file.
 */
export async function readTenantMcporterConfig(
  tenantId: TenantId,
): Promise<{ mcpServers: Record<string, unknown> }> {
  const configPath = tenantMcporterConfigPath(tenantId);
  try {
    await access(configPath, fsConstants.R_OK);
    const raw = await readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed.mcpServers ? parsed : { mcpServers: {} };
  } catch {
    return { mcpServers: {} };
  }
}

/**
 * Write the tenant's mcporter config atomically (write-temp + rename).
 */
export async function writeTenantMcporterConfig(
  tenantId: TenantId,
  config: { mcpServers: Record<string, unknown> },
): Promise<void> {
  await ensureTenantDir(tenantId);
  const finalPath = tenantMcporterConfigPath(tenantId);
  const tmpPath = `${finalPath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  // Rename is atomic on POSIX
  const { rename } = await import('node:fs/promises');
  await rename(tmpPath, finalPath);
}

// ---------------------------------------------------------------------------
// Runtime construction
// ---------------------------------------------------------------------------

export interface TenantMcpRuntime {
  runtime: Runtime;
  /** Always call when done — closes transports for all servers used in this runtime. */
  close: () => Promise<void>;
}

/**
 * Create a fresh mcporter runtime scoped to one tenant. Caller must call
 * `close()` when finished — typically inside a try/finally inside a
 * LangGraph node.
 */
export async function getTenantMcpRuntime(tenantId: TenantId): Promise<TenantMcpRuntime> {
  await ensureTenantDir(tenantId);
  const configPath = tenantMcporterConfigPath(tenantId);

  const runtime = await createRuntime({
    configPath,
    clientInfo: { name: 'contra', version: '0.1.0' },
    // OAuth flows aren't viable inside server-side workflows; the connect
    // graph should issue the URL to the user's browser, not block here.
    oauthTimeoutMs: 1000,
  });

  return {
    runtime,
    close: () => runtime.close(),
  };
}

// ---------------------------------------------------------------------------
// Convenience: list and call without dealing with lifecycle yourself
// ---------------------------------------------------------------------------

/**
 * List the tools exposed by an MCP server, scoped to a tenant's config.
 * Returns name + description + schema. Useful for the connection wizard's
 * tool-picker step.
 */
export async function listToolsForTenant(
  tenantId: TenantId,
  server: string,
): Promise<ServerToolInfo[]> {
  const { runtime, close } = await getTenantMcpRuntime(tenantId);
  try {
    return await runtime.listTools(server, { includeSchema: true, autoAuthorize: false });
  } finally {
    await close();
  }
}

/**
 * Call a single MCP tool on behalf of a tenant. Used from inside LangGraph
 * nodes when the work is one-shot.
 */
export async function callToolForTenant(
  tenantId: TenantId,
  server: string,
  toolName: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  const { runtime, close } = await getTenantMcpRuntime(tenantId);
  try {
    return await runtime.callTool(server, toolName, args ? { args } : undefined);
  } finally {
    await close();
  }
}

/**
 * Add or update an MCP server entry in the tenant's mcporter.json.
 * Idempotent — overwrites on key collision.
 */
export async function upsertTenantMcpServer(
  tenantId: TenantId,
  serverName: string,
  definition: Record<string, unknown>,
): Promise<void> {
  const config = await readTenantMcporterConfig(tenantId);
  config.mcpServers[serverName] = definition;
  await writeTenantMcporterConfig(tenantId, config);
}

/**
 * Remove an MCP server entry from the tenant's mcporter.json. Used on
 * integration disconnect.
 */
export async function removeTenantMcpServer(
  tenantId: TenantId,
  serverName: string,
): Promise<void> {
  const config = await readTenantMcporterConfig(tenantId);
  delete config.mcpServers[serverName];
  await writeTenantMcporterConfig(tenantId, config);
}
