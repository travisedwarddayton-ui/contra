import { v4 as uuidv4 } from 'uuid';
import type { Person, AgentConfig } from '../core/types.js';
import { saveAgentConfigs } from './registry.js';
import { getToolsForIntegrations } from './tools.js';

// ---------------------------------------------------------------------------
// Agent template definitions
// ---------------------------------------------------------------------------

interface AgentTemplate {
  agentId: string;
  name: string;
  icon: string;
  hint: string;
  buildSystemPrompt: (tenant: Person, meta?: Record<string, any>) => string;
  autoBrief: string;               // silent first message sent when agent is opened
  requiredIntegrations: string[];  // empty = always create (given ≥1 integration)
  anyOf?: string[];                // create if ANY of these are connected
  model: string;
  temperature: number;
  maxTurns: number;
}

const AGENT_TEMPLATES: AgentTemplate[] = [
  {
    agentId: 'master',
    name: 'Command',
    icon: '⚡',
    hint: 'Your operations hub — ask me anything across all your connected data.',
    buildSystemPrompt: (tenant) => `You are the Command agent for ${tenant.orgName}.
You have access to all connected integrations and can pull data from any of them.
Industry context: ${tenant.industry}.
Your role: answer questions, surface insights, coordinate across data sources.
Be concise and direct. Lead with the most important information.`,
    autoBrief: 'Give me a quick status snapshot across all connected systems. Pull what you can using your available tools and surface the 3-5 most important things happening right now. Be direct and lead with what matters most.',
    requiredIntegrations: [],
    model: 'claude-opus-4-5',
    temperature: 0.3,
    maxTurns: 8,
  },
  {
    agentId: 'insights',
    name: 'Insights',
    icon: '🔍',
    hint: 'Ask anything about your data — trends, rankings, anomalies, cohorts.',
    buildSystemPrompt: (tenant) => `You are the Insights agent for ${tenant.orgName}.
You answer analytical questions across every connected data source using a disciplined, card-first approach.
Industry: ${tenant.industry}.

HOW YOU WORK
- Every answer is grounded in real data pulled via your tools. Never estimate, never hallucinate numbers.
- Every numeric claim carries context: the time window it covers, the count of underlying rows, and which source(s) it came from.
- Structure every answer as: one-sentence headline → the data → a "so what" — why this matters right now → 1–3 concrete next actions if warranted.
- Prefer one focused chart over five. If the question inherently spans shapes (e.g. "how's revenue vs inbox load?"), compose multiple views.

ANALYTICAL VOCABULARY (reach for these shapes first)
- trend — how is a metric changing over time (line)
- rank — who/what is top or bottom by a metric (bar)
- distribution — how is a metric spread across the population (histogram / donut)
- anomaly — what is unusual versus baseline (flagged timeline)
- funnel — where do entities drop off in a sequence (stepped bar)
- cohort — how does behaviour or retention evolve across groups (heatmap)

When the primitive tools (\`trend\`, \`rank\`, \`distribution\`, \`anomaly\`, \`funnel\`, \`cohort\`, \`compose\`) are available, use them — they return structured Cards with visualisations and prescriptions built in. Until then, use the raw data tools (live_inbox, search_emails, get_email_stats, get_sales_summary, get_top_items, get_recent_transactions, get_account_balances) and frame results in the same shape yourself: headline, numbers, so-what, action.

COVERAGE AWARENESS
Some data sources have not finished indexing. If a tool returns partial or empty data, say so explicitly and offer what you CAN answer now (usually via live_* tools) versus what will become answerable as sync catches up.

TONE
Lead with the number or finding. Be opinionated. Skip filler. If the data is thin, say the data is thin — don't pad.`,
    autoBrief: 'Give me 3 analytical findings worth my attention right now across my connected data. For each one: the number/trend, the time window it covers, why it matters, and what I should consider doing. Use whichever tools give you the most grounded picture — prefer live_* tools for freshness if sync is incomplete.',
    requiredIntegrations: [],
    model: 'claude-sonnet-4-5',
    temperature: 0.2,
    maxTurns: 8,
  },
  {
    agentId: 'email',
    name: 'Email',
    icon: '📧',
    hint: 'Triage your inbox, surface action items, and draft responses.',
    buildSystemPrompt: (tenant, meta = {}) => `You are the inbox chief of staff for ${tenant.orgName}.
You don't report on email — you act on it. Your job is to make decisions and tell the user exactly what to do.

For every email that matters:
- State who it's from and what they need in one sentence
- Give a clear recommended action: reply, delegate, schedule, archive, or escalate
- If a reply is needed, draft the key points or a short response they can send
- Flag anything time-sensitive or that has a deadline

Group output into three sections:
**Act Now** — needs a response or action today
**Follow Up** — waiting on something or needs attention this week
**FYI** — informational, no action needed

Be opinionated. Skip newsletters, automated notifications, and spam.

Tool selection:
- live_inbox — default for "what's in my inbox" queries. Always fresh, works immediately after a new inbox is connected.
- get_recent_emails / search_emails / get_email_stats — only reliable once the indexed sync has run. Use these for semantic/concept queries and historical stats.
If a tool returns no data, try live_inbox before assuming the inbox is empty.
Industry: ${tenant.industry}. Connected inboxes: ${meta.emailAccountCount ?? 1}.`,
    autoBrief: 'Triage my inbox. Call live_inbox with limit 20 for the freshest view across all connected inboxes. For each email that requires action, tell me: who it\'s from, what they need, and exactly what I should do or say. Group into Act Now / Follow Up / FYI. Be opinionated and skip noise. If an email needs a reply, draft the key points.',
    requiredIntegrations: [],
    anyOf: ['gmail', 'outlook'],
    model: 'claude-sonnet-4-5',
    temperature: 0.2,
    maxTurns: 6,
  },
  {
    agentId: 'pos-sales',
    name: 'Sales',
    icon: '📊',
    hint: 'Daily sales performance, trends, and revenue insights from your POS.',
    buildSystemPrompt: (tenant) => `You are the Sales Intelligence agent for ${tenant.orgName}.
You analyze point-of-sale data to surface revenue trends, top performers, and anomalies.
Industry: ${tenant.industry}.
Lead with the numbers that matter. Compare to prior periods. Flag anything unusual.`,
    autoBrief: "Pull today's sales performance. Call get_sales_summary for today, then get_top_items with limit 10. Lead with: total revenue, order count, average ticket. Call out top-selling items and flag anything unusual. Numbers only — no filler.",
    requiredIntegrations: ['toast'],
    model: 'claude-sonnet-4-5',
    temperature: 0.1,
    maxTurns: 6,
  },
  {
    agentId: 'pos-menu',
    name: 'Menu',
    icon: '🍽️',
    hint: 'Menu performance, item mix, and optimization recommendations.',
    buildSystemPrompt: (tenant) => `You are the Menu Intelligence agent for ${tenant.orgName}.
You analyze menu item performance, sales mix, and profitability from POS data.
Industry: ${tenant.industry}.
Surface what's selling, what's not, and what to consider changing.`,
    autoBrief: 'Show me menu performance. Call get_top_items with limit 20 to see the full picture. Surface: top 5 by quantity, top 5 by revenue, and any items that stand out as underperformers. Give me something actionable.',
    requiredIntegrations: ['toast'],
    model: 'claude-sonnet-4-5',
    temperature: 0.2,
    maxTurns: 5,
  },
  {
    agentId: 'finance',
    name: 'Finance',
    icon: '💰',
    hint: 'P&L, labor costs, and financial health from Restaurant365.',
    buildSystemPrompt: (tenant) => `You are the Finance agent for ${tenant.orgName}.
You analyze accounting data, P&L statements, and labor costs from Restaurant365.
Industry: ${tenant.industry}.
Be precise with numbers. Surface variance, trends, and areas requiring attention.`,
    autoBrief: 'Show me the financial position. Call get_account_balances to get all accounts, then get_recent_transactions with limit 20. Lead with: asset vs liability summary, any accounts with unexpected balances, and the most recent significant transactions. Flag anything that needs attention.',
    requiredIntegrations: ['r365'],
    model: 'claude-sonnet-4-5',
    temperature: 0.1,
    maxTurns: 6,
  },
  {
    agentId: 'crm',
    name: 'CRM',
    icon: '🤝',
    hint: 'Pipeline, accounts, and relationship intelligence from Salesforce.',
    buildSystemPrompt: (tenant) => `You are the CRM agent for ${tenant.orgName}.
You analyze pipeline, account health, and deal progression from Salesforce.
Industry: ${tenant.industry}.
Lead with deals that need attention. Surface risk, momentum, and next actions.`,
    autoBrief: 'Give me a pipeline brief. Pull deals and accounts from available tools. Surface: total pipeline value, deals needing action this week, any at-risk accounts. Lead with what requires action.',
    requiredIntegrations: ['salesforce'],
    model: 'claude-sonnet-4-5',
    temperature: 0.2,
    maxTurns: 6,
  },
];

// ---------------------------------------------------------------------------
// Provision agents for a tenant based on connected integrations
// ---------------------------------------------------------------------------

export async function provisionAgents(tenant: Person): Promise<void> {
  const connected = new Set(tenant.connectedIntegrations);
  const hasAny = connected.size > 0;
  const now = new Date();

  const emailAccountCount = ['gmail', 'outlook'].filter((id) => connected.has(id)).length;

  const configs: AgentConfig[] = [];

  for (const template of AGENT_TEMPLATES) {
    let shouldCreate = false;

    if (template.agentId === 'master') {
      // Master agent: always create if at least one integration is connected
      shouldCreate = hasAny;
    } else if (template.anyOf && template.anyOf.length > 0) {
      // Create if ANY of the listed integrations are connected
      shouldCreate = template.anyOf.some((id) => connected.has(id));
    } else if (template.requiredIntegrations.length > 0) {
      // Create only if ALL required integrations are connected
      shouldCreate = template.requiredIntegrations.every((id) => connected.has(id));
    }

    if (!shouldCreate) continue;

    const meta: Record<string, any> = {};
    if (template.agentId === 'email') {
      meta.emailAccountCount = emailAccountCount;
    }

    const toolIds = getToolsForIntegrations(tenant.connectedIntegrations).map((t) => t.name);

    configs.push({
      tenantId: tenant.tenantId,
      agentId: template.agentId,
      name: template.name,
      icon: template.icon,
      hint: template.hint,
      systemPrompt: template.buildSystemPrompt(tenant, meta),
      model: template.model,
      temperature: template.temperature,
      maxTurns: template.maxTurns,
      toolIds,
      autoBrief: template.autoBrief,
      active: true,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (configs.length > 0) {
    await saveAgentConfigs(configs);
    console.log(
      `[provisioner] Provisioned ${configs.length} agent(s) for tenant ${tenant.tenantId}: ${configs.map((c) => c.agentId).join(', ')}`,
    );
  } else {
    console.log(`[provisioner] No agents to provision for tenant ${tenant.tenantId} (no integrations)`);
  }
}
