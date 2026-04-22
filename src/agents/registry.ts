import { agentConfigsCol } from '../core/db/mongo.js';
import type { AgentConfig } from '../core/types.js';

// ---------------------------------------------------------------------------
// Get all active agents for a tenant
// ---------------------------------------------------------------------------

export async function getAgentList(tenantId: string): Promise<AgentConfig[]> {
  const col = await agentConfigsCol(tenantId);
  return col
    .find({ active: true }, { projection: { _id: 0 } })
    .sort({ name: 1 })
    .toArray() as Promise<AgentConfig[]>;
}

// ---------------------------------------------------------------------------
// Get single agent config
// ---------------------------------------------------------------------------

export async function getAgentConfig(
  tenantId: string,
  agentId: string,
): Promise<AgentConfig | null> {
  const col = await agentConfigsCol(tenantId);
  return col.findOne({ agentId }, { projection: { _id: 0 } }) as Promise<AgentConfig | null>;
}

// ---------------------------------------------------------------------------
// Save a single agent config (upsert)
// ---------------------------------------------------------------------------

export async function saveAgentConfig(config: AgentConfig): Promise<void> {
  const col = await agentConfigsCol(config.tenantId);
  await col.updateOne(
    { agentId: config.agentId },
    { $set: { ...config, updatedAt: new Date() } },
    { upsert: true },
  );
}

// ---------------------------------------------------------------------------
// Save multiple agent configs
// ---------------------------------------------------------------------------

export async function saveAgentConfigs(configs: AgentConfig[]): Promise<void> {
  await Promise.all(configs.map(saveAgentConfig));
}

// ---------------------------------------------------------------------------
// Delete agent config
// ---------------------------------------------------------------------------

export async function deleteAgentConfig(tenantId: string, agentId: string): Promise<void> {
  const col = await agentConfigsCol(tenantId);
  await col.deleteOne({ agentId });
}
