---
adr: 0001
title: "Agentic Integration via LangGraph + mcporter + OpenClaw-channels"
status: Accepted
date: 2026-05-07
accepted: 2026-05-07
revised: 2026-05-07 (rev-4 — boring stack, LangGraph runtime, drop bespoke gateway machinery)
authors: [Travis Dayton]
phase: H (Architecture Change Management) — triggered by Phase A reset on integration strategy
supersedes: none
related:
  - ADF §P.3 (Principles AP-01, AP-02, AP-07, AP-09)
  - ADF §A.4 (Target Capability Assessment — multi-SOR ingest, OAuth refresh)
  - ADF §B.1 ("Connect & Sustain" capability)
  - ADF §C (data architecture, canonical layer)
---

# ADR 0001 — Agentic Integration via LangGraph + mcporter + OpenClaw-channels

## Status

**Accepted (rev-4) — 2026-05-07.** Architecture Board (Travis) signed off after rev-4 prior-art audit. Phase 0 spike begins immediately; data-model foundation (`docs/architecture/bricks/data-model-multitenancy.md`) is in place: per-tenant Mongo + FalkorDB + Redis-prefix isolation provisioned automatically on tenant create + idempotent backfill on startup.

Phase 0 spike must validate before Phase 1 begins:
- LangGraph state graph runs in Contra's Express process
- MongoDBSaver writes checkpoints to the correct per-tenant DB
- `thread_id` structurally enforces tenant boundary
- Two concurrent tenants on the same process don't cross-contaminate state

## Revision history

- **rev-1 (initial):** Integrations modelled as MCP server pointers; agents are domain workflows that call MCP tools directly via mcporter.
- **rev-2:** Integrations promoted to first-class OpenClaw agents owning their lifecycle and emitting canonical entities. Per-tenant gateway processes; agents materialised under each tenant's directory.
- **rev-3:** Agents made generic and shared (loaded once); per-tenant footprint became state-only; topology shifted to a sharded gateway pool with consistent-hashing tenant affinity. Required forking OpenClaw for tenant-scoped channels/memory/sessions.
- **rev-4 (this revision):** **Audit against established prior art revealed substantial reinvention.** Sharded gateway pool, custom ACP enforcement, TaskFlow durable scheduler, gateway fleet manager, and per-tenant config materialisation were all recreating problems solved by stateless web servers, k8s, BullMQ, and standard secrets-in-DB patterns. **The bespoke layer collapses to LangGraph state graphs (agent runtime) + mcporter (MCP client) + OpenClaw used purely as a channel adapter.** Everything else is the boring stack: Express behind nginx, Mongo, Redis, BullMQ, k8s. No OpenClaw fork.

## Context

ADF v1 assigned Contra full ownership of the integration stack: per-provider connector code, bespoke wizard flows, OAuth refresh, canonical normalisation, scheduling. With 22 catalog entries (10 live, 12 `comingSoon`), half the catalog lacks a public off-the-shelf integration package.

Three industry developments collapse most of the bespoke surface:

1. **Model Context Protocol (MCP)** and **mcporter** (v0.8.1) reduce per-provider tool integration to a packaged concern.
2. **LangGraph** (`@langchain/langgraph`, TypeScript-native) provides production-grade stateful agent runtime: explicit state graphs, MongoDB checkpointer, native streaming, human-in-the-loop interrupts, time-travel debugging, and subgraph composition for cross-agent calls.
3. **OpenClaw** (v2026.4.15) provides ~25 channel extensions (WhatsApp, iMessage, Slack, Telegram, Signal, Matrix, etc.) with channel routing, device pairing, and message delivery.

Pursuing the original plan duplicates work this ecosystem now solves. Earlier revisions of this ADR also re-engineered problems prior art has solved for two decades (process supervision, tenant routing, durable job scheduling, inter-service messaging). **rev-4 cuts to the boring stack.**

## Decision

**Adopt LangGraph as Contra's in-process agent runtime, mcporter as the universal MCP transport, and OpenClaw as a pure channel adapter.** Contra retains ownership of multi-tenancy, the analytical contract (primitives, Cards, prescriptions, rules, visualisation), and the marketplace UI.

Five foundational decisions:

1. **The agent runtime lives inside Contra's Express process.** No external gateway, no sharded pool, no per-tenant subprocess. Contra scales horizontally as a stateless web service behind nginx; state lives in Mongo.
2. **Each integration is a LangGraph `StateGraph`** (`stripe-agent`, `holded-agent`, `toast-agent`, …). One definition shared by all tenants. Tenancy lives in `thread_id`: `tenant:<tenantId>:agent:<agentId>:thread:<threadId>`.
3. **Domain agents are also LangGraph state graphs** (`cashflow`, `supplier-billing`, `prep-list`, `inbox-triage`). They have no MCP tools of their own; they compose integration agents via subgraph invocations or the `Send` API.
4. **Scheduled work** (per-integration refresh, reauth retries, delivery retries) **runs on BullMQ.** Not in LangGraph, not bespoke.
5. **OpenClaw is used as a channel-only adapter**, unmodified. A single stub agent (`contra-bridge`) on a single OpenClaw instance receives all inbound channel messages and webhooks them to Contra; outbound delivery uses OpenClaw's HTTP delivery API.

## Layer ownership

| Concern | Owner | Notes |
|---|---|---|
| HTTP API surface, marketplace UI, multi-tenant routing | **Contra (Express)** | Behind nginx in production |
| Primitives, Cards, prescriptions, rule engine, visualisation, canonical schema | **Contra** | Unchanged from ADF v1 |
| Auth: OAuth, session, OIDC | **Contra** (express-session + Mongo store) | Existing pattern, unchanged |
| Per-provider OAuth tokens, apikey storage | **Contra** (existing `oauth_tokens` collection, `encryptToken()`) | Per-tenant Mongo, encrypted at rest |
| Agent runtime: state graphs, subgraphs, checkpointing, interrupts, streaming | **LangGraph (`@langchain/langgraph`)** | In-process; MongoDBSaver checkpointer in tenant DB |
| Per-provider canonical mapping (provider shape → CanonicalTransaction etc.) | **Integration agent's nodes** | Provider knowledge encapsulated inside the agent |
| MCP client: tool discovery, OAuth/apikey for provider, tool invocation | **mcporter** (in-process TS runtime) | Per-tenant config: `/var/contra/tenants/<id>/mcporter.json` |
| The MCP servers themselves | **Third-party** (Stripe, Linear, Google-Workspace, …) **or self-hosted** (Holded, Toast, R365, TheFork — standalone npm packages, publishable to clawhub) | Reusable across all Travis's projects |
| Scheduled jobs (refresh, reauth retry, delivery retry) | **BullMQ** (Redis-backed) | Not LangGraph, not bespoke |
| Channel I/O (WhatsApp, Slack, iMessage, Telegram, Signal, …) | **OpenClaw** (single instance, unmodified) | Stub agent webhooks Contra on inbound; Contra POSTs to OpenClaw delivery API on outbound |
| Process supervision, horizontal scale, deployment | **k8s + nginx** | Standard. Express replicas behind a load balancer. |
| Time-travel debugging, replay, audit trail | **LangGraph checkpoints in Mongo** | AP-07 strengthened |

## Topology

```
                         nginx (TLS, rate-limit, static)
                                       ↓
                ┌─────────── Contra Express replicas ───────────┐
                │  (stateless, horizontally scaled by k8s HPA)  │
                │                                                │
                │  /api/integrations    /api/agents/:id/invoke   │
                │  /api/cards           /api/channels/inbound    │
                │            ↓                                    │
                │  LangGraph runtime (in-process)                 │
                │    StateGraph per agent                         │
                │    MongoDBSaver checkpointer                    │
                │    thread_id = tenant:<id>:agent:<a>:thread:<t> │
                │            ↓                                    │
                │  mcporter (in-process TS runtime)               │
                │    --config /var/contra/tenants/<id>/mcporter.json
                └────────────────────────────────────────────────┘
                       ↕                              ↕
            ┌──────────────────┐              ┌──────────────────┐
            │  Mongo (state)    │              │  Redis (BullMQ)  │
            │  - tenants        │              │  - refresh queue │
            │  - per-tenant DBs │              │  - reauth queue  │
            │  - LG checkpoints │              │  - delivery rty  │
            │  - oauth_tokens   │              └──────────────────┘
            └──────────────────┘
                                       ↕ HTTP webhook ↔ delivery
                              ┌──────────────────────────┐
                              │  OpenClaw (UNMODIFIED)    │
                              │  Single instance, channel  │
                              │  adapter only.             │
                              │                            │
                              │  contra-bridge stub agent: │
                              │    inbound → POST Contra   │
                              │  Outbound: Contra POSTs    │
                              │    to /api/messages        │
                              └──────────────────────────┘

Per-tenant filesystem (small, credentials only):
  /var/contra/tenants/<tenantId>/
    └─ mcporter.json    ← MCP server URLs + OAuth token cache
                          (read at runtime, encrypted at rest)
```

## AP-02 — tenant isolation

The boundary is two-layered:

| Boundary | Enforces |
|---|---|
| **Tenant DB** (per-tenant Mongo + FalkorDB; existing) | All persisted business data, LangGraph checkpoints |
| **thread_id namespace** in LangGraph state | Every checkpoint write/read is scoped by `tenant:<id>:…`; the checkpointer query filters by thread_id; cross-tenant reads structurally impossible from inside a graph |

tenantId comes from Contra's user session at API entry. Inside any LangGraph node, tenantId is a required field of the state object; node functions construct mcporter config paths and DB queries from it. **No node code accepts a tenantId as a free parameter from a tool result or a downstream agent's response** — only from the state object the runtime supplies.

## Cross-agent communication

LangGraph provides three primitives, all used:

| Primitive | Use |
|---|---|
| **Subgraph invocation** | Domain agent calls integration agent's graph as a subgraph: `await stripeAgent.invoke({tenantId, window: '7d'}, {configurable: {thread_id}})`. Synchronous, deterministic, no LLM round-trip. Returns canonical entities. |
| **`Send` API** | Parallel fan-out: a `cashflow` graph dispatches `Send` to `stripe-agent` + `holded-agent` + `r365-agent` simultaneously; LangGraph aggregates results in a join node. Same execution semantics, parallel. |
| **Streaming events** | A graph in execution emits state-update events that another part of Contra (UI, logs, channel) can subscribe to. Used for live UI streaming and for OpenClaw outbound delivery. |

For cross-process or async patterns (rare; reserved for fan-out beyond a single request lifecycle), use BullMQ jobs that re-enter the graph runtime with the right `thread_id`.

## Unified connection wizard

Replaces today's three parallel paths with one shell, identical for every integration:

| Step | UI | Backend |
|---|---|---|
| 1. Authenticate | "Connect <provider>" button | Contra dispatches the integration agent's `connect` subgraph with `{tenantId}`. The subgraph runs `mcporter --config /var/contra/tenants/$tenantId/mcporter.json auth <server>` (mcporter handles OAuth / apikey / stdio bootstrap and auto-detects hosted MCPs needing browser login). |
| 2. Pick tools / scopes | Multi-select against discovered tools | The subgraph calls `mcporter list <server> --schema --json`; UI shows the catalog. |
| 3. Confirm | Review + "Connect" | Tool grants persist in the tenant's `mcporter.json`. The integration is recorded in `connected_integrations`. BullMQ schedules the agent's first refresh job. |

For `partner` / `comingSoon` integrations the shell collapses step 1 to guidance + "notify when approved" — same chrome.

The catalog (`registry.ts`) gains, per integration:
```ts
agentModule: string  // e.g. './agents/stripe' — exports a LangGraph StateGraph
mcpServer: { url: string; kind: 'http' } | { command: string; args?: string[]; kind: 'stdio' }
```

## Domain agents

Domain agents (one per workflow family — `cashflow`, `supplier-billing`, `prep-list`, `inbox-triage`, `reservations`, etc.) are LangGraph state graphs in `src/agents/<name>/graph.ts`. They have **no MCP tools**; their tool surface is integration-agent subgraph invocations and Contra-internal functions (Card emit, primitive run, prescription dispatch).

A tenant "having" a domain agent means a row in `tenant_agents` (Mongo) with per-tenant config (schedule, channel destinations, approval thresholds). The agent code is the shared module. `provisionAgents(tenantId)` becomes "ensure `tenant_agents` rows are correct + the relevant scheduled BullMQ jobs are registered."

## OpenClaw as channel adapter

OpenClaw runs **unmodified** as a single instance (or HA pair). The agent runtime is not used; only its channel I/O.

Configuration:
- One generic OpenClaw agent (`contra-bridge`) handles all inbound messages.
- `contra-bridge`'s only tool: forward `{channel, channelAccount, fromIdentity, body, attachments}` to `POST https://contra/api/channels/inbound`.
- Contra's webhook handler resolves `channelAccount` → `tenantId` (tenants register their channels in `tenant_channels`), opens the appropriate LangGraph thread, dispatches the message into the graph.
- Outbound: when a graph node wants to deliver a message, Contra `POST`s to OpenClaw's delivery API (`/api/messages`) with `{channel, to, body, attachments}`. OpenClaw handles delivery, retry, and provider-specific quirks.

OpenClaw stays single-tenant inside its own process. Tenant scoping happens entirely in Contra.

## Prior-art audit

Each component classified by maturity of the prior art it leans on:

| Component | Class | Prior art leveraged |
|---|---|---|
| Express HTTP server + middleware | **Established (15+ yr)** | Connect/Express ecosystem |
| nginx reverse proxy + TLS | **Established (20+ yr)** | nginx |
| Mongo per-tenant DB pattern | **Established (15+ yr)** | Standard multi-tenant DB design |
| OAuth + session + secret encryption | **Established (10+ yr)** | express-session, KMS-style key wrapping |
| Redis + BullMQ for scheduled work | **Established (10+ yr)** | Sidekiq-pattern queue, Node port |
| k8s Deployment + HPA for horizontal scale | **Established (10+ yr)** | k8s |
| OpenClaw for channel I/O | **Mature (single product)** | Replaces ~25 SDK integrations |
| **LangGraph for agent state machines** | **Emerging (best-in-class 2026)** | LangChain ecosystem; production-tested |
| **mcporter for MCP transport** | **Emerging (protocol from 2024)** | Mature TS client; the standard |
| **MCP servers themselves** | **Emerging** | Stripe / Google / Linear / etc. official MCPs; self-hosted for the rest |
| **LangGraph subgraphs for cross-agent calls** | **Emerging-but-natural** | Just function composition with checkpointing |
| **`thread_id` namespace for tenant isolation** | **Emerging-but-natural** | LangGraph's `thread_id` is the documented multi-tenancy primitive |

**Nothing in this ADR builds bespoke infrastructure where established prior art exists.** The only things authored here are LangGraph graph definitions (Contra's domain logic) and self-hosted MCP servers (Holded, Toast, R365, TheFork) — both of which are unavoidable: the first is the product; the second is the missing market piece.

## Consequences

### Positive

- **Unified connection wizard.** One UX shell across all integrations; per-provider variance lives entirely inside the integration agent's `connect` subgraph.
- **Encapsulation per integration.** Each integration agent is the single source of truth for its provider — auth, schema, error mapping, canonical projection.
- **Approval gates per provider.** `gmail-agent`'s send-email node uses `interrupt()`. `holded-agent`'s post-invoice node likewise. AP-07 extended to actions, scoped per provider.
- **Channel reach for free.** OpenClaw's WhatsApp / iMessage / Telegram / Slack delivery becomes available to tenants. Spanish bakery owners can DM their agent.
- **AP-09 strengthened.** State graphs are declarative.
- **Time-travel debugging.** Any production cashflow run can be replayed from any checkpoint. Audit trail is automatic.
- **Streaming-native UX.** Token-by-token responses, intermediate state visible in UI, no extra plumbing.
- **No OpenClaw fork.** Use it as shipped.
- **No bespoke gateway machinery.** Contra is just a Node web service. k8s handles process supervision, scaling, rolling updates.
- **Reusable property.** Self-built MCP servers ship as standalone npm packages + clawhub skills. Usable from Claude Code, Cursor, Codex, OpenClaw-elsewhere.
- **Token economics.** LangGraph state-machine planning replaces LLM re-planning per step. Subgraph invocations are deterministic. LLM only at explicit `llm` nodes.

### Negative / managed

- **AP-01 (canonical-first) refined.** Canonicalisation moves into integration-agent nodes. See "Dispensations."
- **Greenfield rewrite of `src/integrations/connectors/*` and `src/agents/*` and most of `src/core/canonical/`.** ~60% of source disappears; replaced by LangGraph state graphs + MCP server pointers. Migration is staged.
- **LangGraph TS is newer than LangGraph Python.** Mitigation: pin version; test thoroughly; if hit a TS-specific limitation, evaluate Python sidecar (unlikely).
- **OpenClaw single instance is a SPOF for channels.** Mitigation: HA pair behind a load balancer if/when channel volume justifies it.
- **mcporter version drift.** Mitigation: pin exact version; vendor self-hosted MCP servers.

## ADF dispensations

| Principle | Status | Rationale |
|---|---|---|
| **AP-01 Canonical-first** | **Refined.** Canonicalisation moves from `src/core/canonical/` into integration-agent nodes (`summarize_*`, `list_*`, `get_*`). Every integration agent's exposed subgraph returns canonical entities — never raw provider shapes. Primitives still read canonical (unchanged). | Encapsulates provider knowledge inside the integration agent and removes a class of leak. |
| **AP-02 Tenant isolation** | **Re-grounded.** Boundary is per-tenant DB + thread_id namespace. tenantId comes from session, never from caller; node functions build paths/queries from state, never from upstream-supplied strings. | Process-per-tenant rejected on memory grounds (rev-3 audit); structural enforcement via thread_id is sufficient at v1 scale. |
| AP-03 Single output contract | Unchanged. Cards remain the only agent ↔ UI artifact. | — |
| AP-04 Constrained visual spec | Unchanged. | — |
| AP-05 Grounded prescriptions | Unchanged. | — |
| AP-06 Progressive coverage | Unchanged; `live-ok` / `indexed-required` becomes a tag on integration-agent subgraphs. | — |
| AP-07 Auditability | **Strengthened twice.** LangGraph `interrupt()` extends audit from data to actions. Checkpoints make every agent step replayable. | — |
| AP-08 Additive schema evolution | Unchanged. Card `version` and integration-agent canonical-projection version both load-bearing. | — |
| AP-09 Declarative over imperative | **Strengthened.** State graphs are declarative; thread_id-based dispatch is structural. | — |
| AP-10 Locked primitive surface | Unchanged. Six primitives. | — |

## Migration plan

| Phase | Scope | Estimate | Gate |
|---|---|---|---|
| 0 | This ADR signoff + spike under `examples/spike/` | 1–2 days | `stripe-agent` LangGraph state graph in Contra's process; MongoDBSaver checkpointer; mcporter calls against `mcp.stripe.com`; two-tenant interleaved invocation verifying state isolation via thread_id; emit a Card |
| 1 | Boring-stack baseline: BullMQ + Redis added; nginx config; first integration agent (`stripe-agent`) with full `connect` / `refresh` / `reauth` / `summarize_charges` subgraphs; legacy Stripe connector deleted | 1 week | Stripe connects via the new wizard for any tenant; refresh runs on BullMQ; legacy path retired |
| 2 | First domain agent (`cashflow`) with subgraph invocation of `stripe-agent`; second integration agent (`holded-agent`); first multi-source Card; OpenClaw `contra-bridge` channel adapter deployed for one channel (Slack first, easiest auth) | 1–2 weeks | Cashflow Card produced from cross-agent fan-in for two tenants, with at least one `interrupt()` approval, verified provenance, deliverable to Slack |
| 3 | Remaining live integrations as agents (gmail, outlook, toast, r365, thefork, google_calendar, google_drive, google_business); WhatsApp + iMessage channels enabled | 2–3 weeks | All 10 live integrations running as LangGraph agents; legacy `src/integrations/connectors/*` deleted |
| 4 | Self-hosted MCP servers shipped as standalone npm packages (mcp-holded, mcp-toast, mcp-r365, mcp-thefork); remaining domain agents (`supplier-billing`, `prep-list`, `inbox-triage`, …); legacy `src/agents/*.ts` deleted | 3–4 weeks | All agents are LangGraph state graphs; legacy dirs removed |

Each phase signs an Architecture Contract per ADF §G.2 before work starts.

## Open questions deferred to follow-up ADRs

- **Channel HA.** v1 accepts OpenClaw as a SPOF. Phase H ADR if/when SLO requires HA pair or multi-region.
- **Self-hosted MCP server repo strategy.** Live in Contra's repo or as separate `mcp-<provider>` repos? Lean toward separate (reuse outside Contra); decided in Phase 4 contract.
- **Agent versioning + canary rollout.** When `stripe-agent`'s canonical projection changes, all tenants see new behaviour at once. Likely a `version` field on `tenant_agents` + per-tenant pinning + rolling update; Phase 4 contract decides.
- **"Bring your own agent."** Tenants authoring custom LangGraph state graphs. Out of scope for v1.
- **LangGraph Python sidecar?** If TS hits a hard limitation we don't know about today. Evaluated only if/when needed.

## References

- ADF v1.0 — `docs/architecture/adf.md`
- LangGraph (TS) — <https://langchain-ai.github.io/langgraphjs/>
- LangGraph MongoDBSaver — `@langchain/langgraph-checkpoint-mongodb`
- LangChain MCP adapters — `@langchain/mcp-adapters`
- mcporter v0.8.1 — `/opt/homebrew/lib/node_modules/mcporter` (<https://mcporter.dev>)
- OpenClaw v2026.4.15 — `/opt/homebrew/lib/node_modules/openclaw` (<https://openclaw.ai>) — used as channel adapter only
- BullMQ — <https://docs.bullmq.io/>
- MCP specification — <https://modelcontextprotocol.io>
- Anthropic, "Code execution with MCP" — design guidance
