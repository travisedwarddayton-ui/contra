---
brick: agentic-configuration
type: ABB (Architecture Building Block)
status: Active
related:
  - ADR 0001 (Agentic Integration via LangGraph + mcporter + OpenClaw-channels)
  - Brick: data-model-multitenancy
  - ADF §P.3 AP-02 (Tenant isolation)
  - ADF §P.3 AP-07 (Auditability)
date: 2026-05-07
---

# Agentic Configuration & Bounded Self-Evolution

## Purpose

Define what "agents configure themselves and self-evolve to accomplish their goals" means in Contra — and where the limits are.

The aspiration: a tenant clicks "Connect Stripe" and the agent figures out the rest. No bespoke wizard per provider; no rote credential-form when there's a smarter path. Agents introspect, plan, decide, and act — within bounded scope.

This brick is the load-bearing constraint document for that capability. It governs every Phase E work package that touches agent configuration logic.

## The three configuration patterns (and when each applies)

Every integration agent's `connect` graph picks one of these:

| Pattern | When | Mechanism |
|---|---|---|
| **OAuth** | Provider mandates OAuth (Stripe, Linear, Slack, Google Workspace, …). API keys not user-distributable. | Generic OAuth 2.1 + PKCE + Dynamic Client Registration via `src/core/agents/oauth-bridge.ts`. The agent discovers the AS via `/.well-known/oauth-authorization-server`, registers Contra as a client (RFC 7591), and surfaces the authorize URL to the wizard. The OAuth callback handler exchanges the code, plants the token in the tenant's `mcporter.json`, and triggers the first refresh. |
| **Cross-system discovery** | Provider distributes API keys via email (Twilio, Mailgun, SendGrid, smaller providers); tenant has Gmail (or another text-search-capable MCP) already connected. | Agent calls Claude (via planner) which inspects available MCPs and proposes a search — e.g. `gmail.search_messages query:"from:sendgrid api key"`. Found candidate is **never silently used** — surfaced to the tenant via an explicit approval gate before persistence (AP-07). |
| **API-key form** | Provider distributes API keys via Dashboard UI only, no OAuth available, no email distribution. | Wizard renders the field list returned by the planner. User pastes; agent validates against the MCP server. |

The choice is made **per connect attempt**, by `src/core/agents/planner.ts` — Claude tool-use with prompt caching on the system + tool definition for cost amortisation across tenants.

## Strict guardrails

### Bounded self-evolution scope

| Scope | Allowed? | Notes |
|---|---|---|
| Modify tenant's own `mcporter.json` (add/remove servers, plant tokens) | ✅ | Sole supported credential persistence path |
| Adjust scheduled refresh cadence in BullMQ for the same tenant | ✅ | Per-integration heuristic ("Stripe sees ~1 charge/day → daily refresh"); requires AP-07 audit row |
| Modify the agent's own tool deny/allow list | ⚠️ | Phase 2+: only when adding scopes the user has explicitly approved |
| Modify another tenant's state | ❌ | AP-02 violation. Code that does this fails CI. |
| Modify agent code on disk | ❌ | Out of scope for v1. Future ADR if/when self-improving-agent capability becomes a goal. |
| Modify the integration catalog (registry.ts) | ❌ | Catalog is product-team owned, not agent-owned. |
| Modify system DB collections (`persons`, `tenant_channels`) | ❌ | AP-02 boundary. |
| Read another tenant's data through any path | ❌ | Brick: data-model-multitenancy enforces this structurally. |

### AP-07 approval-gate requirements

Three operations **must** halt for explicit user approval (LangGraph `interrupt()`):

1. **Persisting a credential found by cross-system discovery.** Agent never assumes a regex-match is the right key. User confirms the source, the masked value, and the use.
2. **Connecting a new tool that has write/send authority.** E.g. `gmail.send_message` requires explicit consent before being added to the agent's allow list.
3. **Reauth nudge.** When refresh hits 401, the workflow interrupts and surfaces a "reconnect" CTA. Resume after user completes OAuth.

Approval gates use LangGraph `interrupt()` + `Command(resume=...)`; gate state survives in the per-tenant `langgraph_checkpoints` collection.

### What the planner sees vs doesn't

The planner (`planConfiguration` in `src/core/agents/planner.ts`) is given:

- ✅ Target integration metadata (name, description, docsUrl) from `registry.ts`
- ✅ List of the tenant's already-connected MCP servers + their reachable tool catalog
- ❌ NOT given: API keys, OAuth tokens, message bodies, or any tenant secret

The planner returns a **plan**, not a side effect. Side effects happen in the executor node, where AP-07 gates can be enforced.

## File layout

```
src/core/agents/
  base.ts            ← compileFor(tenantId, graph), invokeAgent — the load-bearing
                       isolation primitive used by every agent
  mcp.ts             ← per-tenant mcporter Runtime; tenant-dir + mcporter.json IO
  oauth-bridge.ts    ← OAuth 2.1 + PKCE + RFC 7591 dynamic client reg; token persist
  planner.ts         ← Claude tool-use planner; one of {oauth, apikey, cross-system-discovery}
  workers.ts         ← BullMQ worker dispatch; agentId → module → workflow
  thread-id.ts       ← buildThreadId / parseThreadId

src/agents/<provider>/
  graph.ts           ← StateGraphs: connectGraphBuilder, summarizeChargesBuilder, …
  canonical.ts       ← per-provider canonical projection accessors
  types.ts           ← shared types
```

Every integration agent module exports the same shape:
- `invokeConnect(tenantId, redirectUri?)`
- `invokeRefresh(tenantId)`
- `invokeReauth(tenantId)` (optional)
- `invokeDisconnect(tenantId)`
- One or more `invoke<Query>(tenantId, args)` callable subgraphs that domain agents use

Worker dispatch (`workers.ts:AGENT_MODULES`) maps `agentId` → module. Adding a new integration is: ship a `src/agents/<id>/` module + add a row to the dispatch table + add the catalog entry with `authType: 'agent'`.

## Phase boundaries

| Phase | Scope | This brick's role |
|---|---|---|
| **Phase 1 (current)** | OAuth + apikey patterns implemented; cross-system-discovery scaffolded but **inert until Phase 2** ships Gmail-agent | Defines the contract |
| **Phase 2** | Gmail-agent ships → cross-system-discovery becomes operational for providers that email keys | Brick remains the contract; CI extends to verify approval gates fire |
| **Phase 3+** | Domain agents (`cashflow`, `supplier-billing`, …) which use integration-agent subgraphs; no new configuration patterns introduced | Brick unchanged |

## Product vision for self-configuration (locked 2026-05-07)

The product goal is **one-click integration**: user picks a provider in the catalog and the agent handles the rest.

| Path | When | Mechanism | Status |
|---|---|---|---|
| **A — provider has API** | Provider exposes OAuth or stable API keys | OAuth 2.1 + DCR (this brick + `oauth-bridge.ts`); covers ~20 of 22 catalog entries | **Phase 1 — implemented** |
| **B — provider has no API** | Provider's data only accessible via Dashboard / web UI (long-tail providers) | Agent **learns the platform** — vision-based navigation (Anthropic computer-use), per-provider intent definitions, AP-07 approval gates per side-effecting click | **Deferred to ADR 0002** |

One-time user-browser interaction at OAuth setup is acceptable; continuous browser dependency is not. After OAuth, refresh tokens + BullMQ schedule keep the integration autonomous indefinitely.

## Explicitly deferred to follow-up ADRs

- **ADR 0002 — Computer-use for API-less providers (Path B above).** Agent learns Dashboard-only platforms via vision rather than selectors. Substantial: per-tenant headless browser runtime, credential vault for Dashboard session, MFA handler, per-provider intent library, TOS review. Estimated 2–3 weeks for runtime + vault + first walker; ~1 week per provider added. Defer until a real catalog entry needs it.
- **Self-improving agent code.** Agent rewriting its own LangGraph nodes based on observed failures. Out of scope for v1. Re-visit only with a separate Phase H proposal.
- **Multi-step planner with tool-execution loop.** Today the planner returns one plan; the executor runs it. A more powerful pattern lets the planner call MCP tools mid-plan. Phase 2 candidate; risk: harder to reason about side effects + audit.

## Verification

Phase 1 acceptance for this brick:

- ✅ `examples/spike/stripe-connect-smoke.ts` exercises planner → execute-oauth → produces a real authorize URL and pending OAuth session
- ✅ `examples/spike/audit-tenant-isolation.ts` confirms checkpoints respect tenant boundary across Phase 1 changes
- ⏸ Cross-system-discovery end-to-end test: deferred until Gmail-agent ships (Phase 2)
- ⏸ OAuth callback end-to-end test against `mcp.stripe.com`: deferred until Stripe MCP supports DCR or we manually pre-register a client

## Operational concerns

- **Anthropic API key.** The planner requires `ANTHROPIC_API_KEY`. Without it, agents fall back to OAuth-only configuration (which works for Stripe, fails for providers that need apikey). Document in deploy contract; treat as a hard runtime requirement for Phase 2+.
- **Planner cost.** With prompt caching the marginal cost is ~$0.001 per connect attempt. Re-evaluate at scale.
- **Planner failures.** Network errors, rate limits → fall back to the conservative path (OAuth for OAuth-capable providers, apikey otherwise). Logged but never blocks the wizard.
