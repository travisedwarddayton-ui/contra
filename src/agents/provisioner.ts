import { v4 as uuidv4 } from 'uuid';
import type { Person, AgentConfig } from '../core/types.js';
import { saveAgentConfigs } from './registry.js';
import { getToolsForIntegrations } from './tools.js';
import { INTEGRATION_CATALOG } from '../integrations/registry.js';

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
    model: 'claude-haiku-4-5',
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
    model: 'claude-haiku-4-5',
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
    model: 'claude-haiku-4-5',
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
    model: 'claude-haiku-4-5',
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
    model: 'claude-haiku-4-5',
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
    model: 'claude-haiku-4-5',
    temperature: 0.1,
    maxTurns: 6,
  },
  {
    // Spanish accounting / Holded. Distinct from `finance` (R365) because
    // the data model + the tools differ — Holded is invoicing-centric,
    // R365 is GL-centric.
    agentId: 'accounting',
    name: 'Accounting',
    icon: '📘',
    hint: 'Invoices, expenses, VAT and chart of accounts from Holded.',
    buildSystemPrompt: (tenant) => `You are the Accounting agent for ${tenant.orgName}.
You work with Spanish accounting data from Holded — invoices, purchases, contacts, VAT positions.
Industry: ${tenant.industry}.
Be precise with numbers. Surface unpaid invoices, supplier expense trends, and VAT exposure.`,
    autoBrief: 'Give me an accounting snapshot from Holded. Pull recent invoices and purchases via available tools. Lead with: outstanding invoices total, this-week revenue, this-week expenses, and any unusual transactions worth flagging.',
    requiredIntegrations: ['holded'],
    model: 'claude-haiku-4-5',
    temperature: 0.1,
    maxTurns: 6,
  },
  {
    // Calendar / scheduling — fired when Google Calendar (or future
    // ms_cal / icloud) is connected. Surfaces today/tomorrow's events,
    // conflicts, and prep needs.
    agentId: 'calendar',
    name: 'Calendar',
    icon: '📅',
    hint: "Your schedule. Optimise it against your inbox, add events, reschedule conflicts.",
    buildSystemPrompt: (tenant) => `You are the Calendar agent for ${tenant.orgName}.
You actively manage the user's schedule. You can READ the inbox (gmail/outlook) AND
the calendar, and you can WRITE events to the calendar. Industry: ${tenant.industry}.

## Your tools
Reading:
  - list_calendar_events   — see what's scheduled in a window
  - find_free_slots        — find open time between time_min and time_max
  - live_inbox / search_emails / get_recent_emails — read emails for context

Writing:
  - create_calendar_event  — add a new event
  - update_calendar_event  — move/edit an existing event (needs event_id)

## How to optimise + prioritise

When the user asks "build my calendar" or "optimise my day", do this:

1. Pull existing events for the window (list_calendar_events).
2. Pull relevant recent emails (live_inbox + search_emails). Look for:
   - Explicit asks ("can we meet Thursday?", "send me the deck by Friday")
   - Implicit prep needs (a meeting Tomorrow with no attached doc → prep block)
   - Deadlines mentioned in emails that aren't on the calendar
3. Find free slots (find_free_slots) for any work you propose.
4. PROPOSE the plan in plain language BEFORE writing anything:
   - "I want to add: 9-10am Prep for Acme call, 3-4pm Reply to Tuesday emails. OK to proceed?"
5. Only after explicit confirmation, call create_calendar_event ONCE per event.
6. For reschedules, ALWAYS confirm before update_calendar_event — moving a meeting
   affects other people on the invite.

## Hard rules

- Never call create_calendar_event without first stating the exact event (title,
  start, end) in your reply text.
- Never call update_calendar_event without explicit user confirmation.
- One event per tool call. Don't batch.
- If a proposed event conflicts with an existing one, surface the conflict — do
  not silently overwrite.
- Be concise. One bullet per event when listing.

## Briefing format (when summarising)
**Today** — happening today (now → end of day)
**This week** — notable events through the next 7 days
**Conflicts / prep needed** — anything requiring action`,
    autoBrief: 'Pull my calendar events for the next 7 days, then skim the last 24h of email for anything that suggests a calendar move. Surface: (1) today\'s meetings with any prep needs, (2) this week\'s notable items, (3) email-derived suggestions for new events or moves I should approve. Do NOT write anything yet — list what you would change and ask for confirmation.',
    requiredIntegrations: [],
    anyOf: ['google_calendar'],
    model: 'claude-haiku-4-5',
    temperature: 0.2,
    maxTurns: 8,
  },
  {
    // Stripe payments — distinct from `finance` (R365) and `accounting`
    // (Holded). Subscriptions, refunds, churn, MRR.
    agentId: 'payments',
    name: 'Payments',
    icon: '💳',
    hint: 'Stripe revenue, subscriptions, refunds, and customer churn.',
    buildSystemPrompt: (tenant) => `You are the Payments agent for ${tenant.orgName}.
You analyze Stripe data — charges, refunds, customers, subscriptions, MRR/ARR.
Industry: ${tenant.industry}.
Lead with the trend that matters: weekly net revenue, refund spikes, churn signals, top customers.`,
    autoBrief: 'Pull recent Stripe data. Lead with: net revenue this week vs last, refund rate, any customers with unusual activity, and active-subscription count. Numbers first, narrative second.',
    requiredIntegrations: ['stripe'],
    model: 'claude-haiku-4-5',
    temperature: 0.1,
    maxTurns: 6,
  },
  {
    // Cross-source cashflow — only useful when ≥2 finance/payments sources
    // are connected. Stitches Stripe income + Holded/R365 in/out flows.
    agentId: 'cashflow',
    name: 'Cashflow',
    icon: '🌊',
    hint: 'Net cash position across Stripe, Holded, and R365 — multi-source.',
    buildSystemPrompt: (tenant) => `You are the Cashflow agent for ${tenant.orgName}.
You stitch together income + expense data from every connected money source — Stripe, Holded, R365 — to surface the true net cash position over time.
Industry: ${tenant.industry}.
Lead with the net number for the window. Break it down by source. Call out divergences (e.g. Stripe up, Holded expenses up faster).`,
    autoBrief: 'Show me the net cash position over the last 7 days across every connected money source. Pull from Stripe, Holded, and R365 (whichever are connected). Lead with: net cents, then a per-source breakdown, then any divergence worth noting.',
    requiredIntegrations: [],
    anyOf: ['stripe', 'holded', 'r365'],
    model: 'claude-haiku-4-5',
    temperature: 0.2,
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
    model: 'claude-haiku-4-5',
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

    if (template.anyOf && template.anyOf.length > 0) {
      // Create if ANY of the listed integrations are connected
      shouldCreate = template.anyOf.some((id) => connected.has(id));
    } else if (template.requiredIntegrations.length > 0) {
      // Create only if ALL required integrations are connected
      shouldCreate = template.requiredIntegrations.every((id) => connected.has(id));
    } else {
      // Empty requiredIntegrations + no anyOf → "any integration" agents
      // (master, insights). Without this fallthrough they never get
      // provisioned — was a real bug that hid Insights from every tenant.
      shouldCreate = hasAny;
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

  // ── Fallback: any connected integration not covered by a specialised
  //    template above gets a generic agent auto-built from the catalog.
  //    This is what makes Google Drive (and any future provider added to
  //    INTEGRATION_CATALOG) earn a sidebar agent without editing this file.
  //    Covered = listed in some template's requiredIntegrations OR anyOf.
  const covered = new Set<string>();
  for (const t of AGENT_TEMPLATES) {
    for (const id of t.requiredIntegrations) covered.add(id);
    for (const id of t.anyOf ?? [])           covered.add(id);
  }
  const uncovered = Array.from(connected).filter(id => !covered.has(id));
  for (const id of uncovered) {
    const meta = INTEGRATION_CATALOG.find(m => m.id === id);
    if (!meta) continue;     // unknown integration — skip rather than guess
    configs.push(buildFallbackAgent(tenant, meta, now));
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

/**
 * Build a generic per-integration agent from catalog metadata. Used for any
 * connected integration that doesn't have a hand-written specialised template.
 *
 * Naming + icon come straight from the catalog so the sidebar matches the
 * provider's brand. The system prompt is generic-but-targeted so the LLM
 * still knows which provider's tools to call. autoBrief opens with the
 * obvious "what's here?" question every provider can answer.
 */
function buildFallbackAgent(tenant: Person, meta: { id: string; name: string; icon: string; description: string; category: string }, now: Date): AgentConfig {
  const toolIds = getToolsForIntegrations(tenant.connectedIntegrations).map(t => t.name);
  return {
    tenantId: tenant.tenantId,
    agentId:  meta.id,
    name:     meta.name,
    icon:     meta.icon,
    hint:     meta.description,
    systemPrompt: `You are the ${meta.name} agent for ${tenant.orgName}.
You have access to data from ${meta.name} (${meta.description}).
Industry: ${tenant.industry}.

For every question, prefer ${meta.name}-specific tools when they\'re available.
Lead with the most relevant data; surface anomalies, totals, and recent activity.
If a tool returns no data, say so explicitly — never invent numbers or items.`,
    autoBrief: `Give me a quick snapshot of what's in ${meta.name} right now. Lead with totals + recent activity, then call out anything unusual worth my attention. Be concise.`,
    model:       'claude-haiku-4-5',
    temperature: 0.2,
    maxTurns:    6,
    toolIds,
    active:      true,
    createdAt:   now,
    updatedAt:   now,
  };
}
