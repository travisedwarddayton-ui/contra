/**
 * Agentic-configuration planner.
 *
 * Given a goal ("connect <integrationId>") and a tenant's currently-connected
 * MCP servers, ask Claude to plan the path. Three possible plans:
 *
 *   1. cross-system-discovery — search a connected system (Gmail) for cached
 *      credentials. Works for providers that email keys (Twilio, Mailgun, …).
 *      Falls through if not found.
 *   2. oauth                  — drive the standard OAuth dance via the
 *      oauth-bridge module. Works for OAuth-mandated MCPs (Stripe, Linear, …).
 *   3. apikey                 — render a credential form and let the user paste.
 *      The classical fallback.
 *
 * The planner returns a structured plan; the calling LangGraph node executes
 * each step with `interrupt()` approval gates per AP-07 (auditability).
 *
 * Bounded self-evolution scope (see brick docs/architecture/bricks/agentic-configuration.md):
 *   ✅ may modify: tenant's own mcporter.json, scheduled refresh cadence,
 *                   tool grants in the agent's allow list
 *   ❌ may NOT modify: other tenants' state, agent code on disk, system DB
 *                       collections, MCP server URLs in the catalog
 */

import Anthropic from '@anthropic-ai/sdk';
import { listToolsForTenant } from './mcp.js';
import { integrationsCol } from '../db/mongo.js';
import type { TenantId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// Plan shape — JSON returned by Claude, validated before execution
// ---------------------------------------------------------------------------

export type ConfigurationPlan =
  | {
      kind: 'cross-system-discovery';
      reason: string;
      /** Which connected MCP server to query, e.g. 'gmail'. */
      source: string;
      /** Tool name on that server, e.g. 'search_messages'. */
      tool: string;
      /** Args for that tool. */
      args: Record<string, unknown>;
      /** Regex to extract the credential from the tool's response text. */
      extractPattern: string;
    }
  | {
      kind: 'oauth';
      reason: string;
      /** Optional scopes to request beyond the default. */
      scopes?: string[];
    }
  | {
      kind: 'apikey';
      reason: string;
      fields: Array<{ key: string; label: string; helpText?: string }>;
    };

// ---------------------------------------------------------------------------
// Connected-context — what the planner sees about the tenant's existing setup
// ---------------------------------------------------------------------------

export interface ConnectedContext {
  /** MCP servers the tenant has already connected, with sample tool names. */
  servers: Array<{
    serverName: string;
    integrationId: string;
    tools: Array<{ name: string; description?: string }>;
  }>;
}

/**
 * Build the connected-context for a tenant. Lists every already-connected
 * MCP server and probes its tool catalog so the planner sees what's
 * actually invokable. Probe is best-effort — auth-gated servers contribute
 * nothing rather than failing the whole call.
 */
export async function buildConnectedContext(tenantId: TenantId): Promise<ConnectedContext> {
  const col = await integrationsCol(tenantId);
  const connected = await col
    .find({}, { projection: { integrationId: 1 } })
    .toArray();

  const servers: ConnectedContext['servers'] = [];
  for (const c of connected) {
    const integrationId = c.integrationId;
    if (!integrationId) continue;
    // serverName == integrationId by convention in rev-4 (see registry.ts)
    try {
      const tools = await listToolsForTenant(tenantId, integrationId);
      servers.push({
        serverName: integrationId,
        integrationId,
        tools: tools.slice(0, 12).map(t => ({ name: t.name, description: t.description })),
      });
    } catch {
      // Auth-gated or otherwise unreachable; skip silently — Claude sees only
      // what's *actually* usable today.
    }
  }
  return { servers };
}

// ---------------------------------------------------------------------------
// Plan request — Claude tool-use loop
// ---------------------------------------------------------------------------

const PLANNER_SYSTEM_PROMPT = `You are Contra's configuration planner.

Goal: configure a new integration for a tenant with minimal friction. You have three plan kinds:

1. cross-system-discovery — when the tenant has a connected system (e.g. gmail) whose tools could find cached credentials for the target. Only choose this if a connected tool is plausibly able to surface the credential (e.g. providers that email API keys: twilio, mailgun, sendgrid).

2. oauth — when the target requires OAuth (e.g. stripe, linear, slack, google-workspace). The standard server-driven flow.

3. apikey — when the target is purely an API-key provider with no OAuth and no email-distribution path; user must paste the key.

Pick the plan that's most likely to succeed without interrupting the user. Stripe specifically does NOT email API keys (they're shown once in Dashboard), so Stripe is always 'oauth'. Twilio and Mailgun email API keys, so they could use cross-system-discovery if Gmail is connected.

You MUST output a single JSON object matching ConfigurationPlan. Use the configure_integration tool to return the plan.`;

// Anthropic input_schema does not support oneOf/anyOf/allOf at the top level
// (verified empirically against API). We flatten to a single object with
// `kind` as a discriminator + all per-kind fields as optionals; runtime
// validation in `validatePlan` enforces "required-given-kind" semantics.
const CONFIGURE_INTEGRATION_TOOL = {
  name: 'configure_integration',
  description:
    'Return a configuration plan. Set `kind` to one of: oauth, apikey, cross-system-discovery. ' +
    'Then fill the fields appropriate for that kind:\n' +
    '  - oauth: optionally include `scopes` (string[]).\n' +
    '  - apikey: include `fields` (array of {key, label, helpText?}).\n' +
    '  - cross-system-discovery: include `source` (integrationId of the connected MCP), ' +
    '`tool` (tool name on that server), `args` (object), `extractPattern` (regex with one capture group). ' +
    'Always include a `reason` string.',
  input_schema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      kind:           { type: 'string', enum: ['oauth', 'apikey', 'cross-system-discovery'] },
      reason:         { type: 'string' },
      // oauth-only
      scopes:         { type: 'array', items: { type: 'string' } },
      // apikey-only
      fields:         {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            key:      { type: 'string' },
            label:    { type: 'string' },
            helpText: { type: 'string' },
          },
          required: ['key', 'label'],
        },
      },
      // cross-system-discovery-only
      source:         { type: 'string' },
      tool:           { type: 'string' },
      args:           { type: 'object' },
      extractPattern: { type: 'string' },
    },
    required: ['kind', 'reason'],
  },
};

// ---------------------------------------------------------------------------
// Plan-acquisition entrypoint
// ---------------------------------------------------------------------------

export interface PlanRequest {
  tenantId:        TenantId;
  integrationId:   string;
  /** Description of the target — pulled from registry.ts: name, description, docsUrl */
  integration: {
    name:        string;
    description: string;
    docsUrl?:    string;
  };
  /** Cached prompt-cache breakpoint to allow repeat plans across tenants. */
  context: ConnectedContext;
}

const ANTHROPIC_MODEL = 'claude-opus-4-7';

let _client: Anthropic | null = null;
function client(): Anthropic {
  if (!_client) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY is required for the configuration planner');
    }
    _client = new Anthropic();
  }
  return _client;
}

/**
 * Ask Claude to plan the configuration path. Single-turn — the planner
 * returns one plan, no multi-step tool-use loop here. Execution of the
 * plan happens in the calling LangGraph node, which is where approval
 * gates and side effects live.
 *
 * Uses prompt caching on the system prompt + tool definition so repeated
 * planner calls across tenants share cache hits.
 */
export async function planConfiguration(req: PlanRequest): Promise<ConfigurationPlan> {
  const userMessage = [
    `Target integration: ${req.integration.name} (id=${req.integrationId})`,
    `Description: ${req.integration.description}`,
    req.integration.docsUrl ? `Docs: ${req.integration.docsUrl}` : '',
    '',
    'Tenant has these MCP servers already connected and reachable:',
    req.context.servers.length === 0
      ? '  (none — cross-system-discovery is not available)'
      : req.context.servers.map(s =>
          `  - ${s.serverName} (${s.integrationId}): tools ${s.tools.map(t => t.name).slice(0, 6).join(', ')}${s.tools.length > 6 ? ', …' : ''}`,
        ).join('\n'),
    '',
    'Pick the configuration plan kind and return it via the configure_integration tool.',
  ].filter(Boolean).join('\n');

  // cache_control on system + tool-def: anthropic-ai/sdk@0.27 doesn't surface
  // these in its types yet, but the wire format honours them. Cast through
  // `any` rather than upgrading the SDK during Phase 1.
  const response = await client().messages.create({
    model: ANTHROPIC_MODEL,
    max_tokens: 1024,
    system: [
      {
        type: 'text',
        text: PLANNER_SYSTEM_PROMPT,
        cache_control: { type: 'ephemeral' },
      } as any,
    ],
    tools: [
      {
        ...CONFIGURE_INTEGRATION_TOOL,
        cache_control: { type: 'ephemeral' },
      } as any,
    ],
    tool_choice: { type: 'tool', name: 'configure_integration' },
    messages: [{ role: 'user', content: userMessage }],
  });

  for (const block of response.content) {
    if (block.type === 'tool_use' && block.name === 'configure_integration') {
      return validatePlan(block.input);
    }
  }
  throw new Error('Planner returned no tool_use block');
}

// ---------------------------------------------------------------------------
// Validation — prevent malformed plans from entering the executor
// ---------------------------------------------------------------------------

function validatePlan(raw: unknown): ConfigurationPlan {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Planner returned non-object plan');
  }
  const p = raw as Record<string, unknown>;
  if (p.kind === 'oauth') {
    return {
      kind:   'oauth',
      reason: String(p.reason ?? 'OAuth required'),
      scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : undefined,
    };
  }
  if (p.kind === 'apikey') {
    if (!Array.isArray(p.fields)) throw new Error('apikey plan missing fields');
    return {
      kind:   'apikey',
      reason: String(p.reason ?? 'API key required'),
      fields: p.fields.map(f => {
        const fo = f as Record<string, unknown>;
        return {
          key:      String(fo.key),
          label:    String(fo.label),
          helpText: typeof fo.helpText === 'string' ? fo.helpText : undefined,
        };
      }),
    };
  }
  if (p.kind === 'cross-system-discovery') {
    return {
      kind:           'cross-system-discovery',
      reason:         String(p.reason ?? 'Search connected systems for cached credentials'),
      source:         String(p.source),
      tool:           String(p.tool),
      args:           (p.args && typeof p.args === 'object') ? p.args as Record<string, unknown> : {},
      extractPattern: String(p.extractPattern),
    };
  }
  throw new Error(`Planner returned unknown plan kind: ${String(p.kind)}`);
}
