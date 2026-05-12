#!/usr/bin/env node
/**
 * Re-run provisionAgents() for every existing tenant.
 *
 * When an AGENT_TEMPLATES entry changes (model, system prompt, autoBrief,
 * forceToolOnTurn, …) the change only lands on a tenant when
 * provisionAgents runs — which normally happens on integration connect or
 * /api/onboarding/complete. For tenants whose integrations are already
 * connected, the in-Mongo agent_configs row stays frozen at whatever
 * shape it had when first provisioned.
 *
 * This script loops every tenant and re-runs the provisioner, which is
 * idempotent (saveAgentConfigs upserts). Use it after editing a template.
 *
 * Run from repo root:
 *   npx tsx scripts/reprovision-agents.mjs
 *
 * Reads env from .env via the regular server bootstrap path.
 */

import 'dotenv/config';
import { personsCol } from '../src/core/db/mongo.js';
import { provisionAgents } from '../src/agents/provisioner.js';

const col = await personsCol();
const tenants = await col.find({}, { projection: { _id: 0 } }).toArray();

if (tenants.length === 0) {
  console.log('[reprovision] no tenants found — nothing to do.');
  process.exit(0);
}

console.log(`[reprovision] re-provisioning ${tenants.length} tenant(s)…`);
for (const t of tenants) {
  try {
    await provisionAgents(t);
  } catch (err) {
    console.error(`[reprovision] tenant ${t.tenantId} failed:`, err?.message ?? err);
  }
}

console.log('[reprovision] done.');
process.exit(0);
