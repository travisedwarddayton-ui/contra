---
title: "Contra Analytical Platform"
subtitle: "Architecture Definition Document (TOGAF ADM)"
author: "Travis Dayton"
date: "2026-04-22"
...

# Architecture Definition Document

**System:** Contra — tenant-scoped analytical agent platform for diverse systems of record
**Framework:** TOGAF 9.2 ADM
**Version:** 1.0 (Initial Architecture Definition)
**Status:** Candidate — awaiting sign-off on Preliminary and Phase A

---

## Document Conventions

- **Building Block (BB)**: reusable, self-contained architecture unit (Architecture BB = logical; Solution BB = implemented).
- **ABB / SBB**: Architecture / Solution Building Block.
- **SOR**: System of Record — any upstream data source the platform ingests or queries live (Gmail, Outlook, Toast, R365, Stripe, HubSpot, Snowflake, etc.).
- **Canonical Entity**: a domain-neutral schema (Email, Order, Transaction, Deal, …) that all SOR adapters map onto.
- **Primitive**: one of six typed analytical operations (`trend`, `rank`, `distribution`, `anomaly`, `funnel`, `cohort`).
- **Card**: single output artifact — the only object that crosses the agent ↔ UI boundary.
- **Rule**: a declarative condition → prescription bound to a canonical entity.

---

# Preliminary Phase — Framework & Principles

## P.1 Purpose

Establish the governance frame, architecture principles, and scope boundaries for the analytical platform before any Phase A work begins. Subsequent phases inherit from this phase; changes to it trigger an Architecture Change Management (Phase H) review.

## P.2 Scope

| In scope | Out of scope (v1) |
|----------|-------------------|
| Multi-tenant analytics over diverse SOR data | Writing data back to SORs beyond email reply |
| Agent orchestration of analytical primitives | Tenant-authored custom metrics |
| Declarative prescription rules | Tenant-authored rules |
| Automated visualisations via constrained spec | Open-ended Vega/Plotly freestyling |
| Progressive coverage (live + indexed) | Real-time streaming analytics |
| Per-inbox OAuth + auto-refresh | Multi-user-per-tenant RBAC (v2) |

## P.3 Architecture Principles

Ten principles. Each has a rationale and an implication. These are the durable invariants — anything that violates a principle requires a dispensation tracked in the Architecture Repository.

| # | Principle | Rationale | Implication |
|---|-----------|-----------|-------------|
| AP-01 | **Canonical-first** | New SOR = adapter, never new primitive code | Every primitive reads canonical entities, never SOR APIs directly |
| AP-02 | **Tenant isolation at the DB boundary** | Reduces query-time leakage risk to near zero | Per-tenant Mongo DB + FalkorDB graph; tenantId from session, never from request body |
| AP-03 | **Single output contract** | Predictable UI, predictable agent output | All agent outputs are `Card` objects; no raw prose tables |
| AP-04 | **Constrained visual spec** | Visual quality is a feature, not a hope | Six chart types; house style baked into renderer; agent cannot override |
| AP-05 | **Grounded prescriptions** | Ungrounded LLM recs lose trust | Rules produce prescriptions; LLM tailors wording only |
| AP-06 | **Progressive coverage** | Value before full sync | Primitives declare `live-ok` / `indexed-required`; cards carry coverage |
| AP-07 | **Auditability end-to-end** | Numbers must be defensible | Every Card carries provenance: sources, window, row count, primitive, params |
| AP-08 | **Additive schema evolution** | SOR and primitive churn is continuous | Card `version` is load-bearing; migrations required for breaking changes |
| AP-09 | **Declarative over imperative** | Rules, joins, metrics are reviewed like data, not code | Metric catalogs, rules, joins, projections live in typed declarative files |
| AP-10 | **Locked primitive surface** | Quality is inversely proportional to primitive count | Six primitives locked for v1; expansion requires Phase H review |

## P.4 Governance Model

- **Architecture Board**: Travis (Chief Architect), plus future tech leads as team scales. Weekly review during active ADM cycles, bi-weekly steady state.
- **Architecture Contracts**: each Phase E work package signs an Architecture Contract (§G.2) committing to specific ABBs, SLOs, and review gates.
- **Architecture Repository** layout:
  - `docs/architecture/adf.md` (this document)
  - `docs/architecture/principles.md` (extracted §P.3 for linkability)
  - `docs/architecture/decisions/NNNN-<slug>.md` (ADRs)
  - `docs/architecture/bricks/` (ABB/SBB definitions)
  - `docs/architecture/contracts/` (Phase-G contracts per work package)

## P.5 Tailoring of TOGAF

Adaptations for a single-architect small-team context:

- Phases B–D run concurrently rather than sequentially; a Phase-C change that invalidates Phase B escalates immediately.
- Phase F (Migration Planning) is reduced to a compressed work-package plan (§F) because v1 has no legacy to migrate from.
- Phase G (Governance) is enforced via PR review + Architecture Contracts + automated compliance checks in CI, not a separate Architecture Board meeting cadence.

---

# Phase A — Architecture Vision

## A.1 Vision Statement

> Contra turns any connected system of record into actionable intelligence within minutes — auditable, visually polished, prescriptive — without requiring pre-built dashboards per SOR or per tenant.

## A.2 Strategic Drivers

1. **Time-to-value**: agent must deliver signal on day one of SOR connection, not after full historical sync.
2. **Long-tail SOR diversity**: tenants connect unpredictable combinations (bakery POS + Spanish accounting + Gmail + bespoke CRM). Bespoke-per-SOR is economically infeasible.
3. **Prescriptive vs descriptive**: tenants want "what should I do" not "here's a chart." Generic LLM prescriptions lose trust; grounded rule-driven prescriptions build it.
4. **Visual trust**: in crowded SMB-analytics space, visual polish carries perceived quality. Weak visuals kill pilots regardless of model quality.
5. **Operator economics**: one architect, LLM costs, and cache discipline must deliver margin at SMB price points.

## A.3 Stakeholders and Concerns

| Stakeholder | Concerns | Addressed in |
|-------------|----------|--------------|
| Tenant operator (owner) | "Does this help me decide today?" | Prescriptions (§C2), auto-dashboard (§C2), progressive coverage (§C1) |
| Tenant admin | "Which inboxes / SORs are attached? Who can see what?" | Account management (§C2), tenant isolation (§P.3 AP-02) |
| Developer (single architect, v1) | "Can I extend without breaking?" | Canonical-first (§P.3 AP-01), locked primitive surface (§P.3 AP-10) |
| LLM cost owner | "Will this margin-out at SMB pricing?" | Cache strategy (§D.5), rule-driven prescription tailoring (§C2) |
| Compliance / data owner | "Where does tenant data live and for how long?" | Data sovereignty (§C1.5), provenance (§P.3 AP-07) |

## A.4 Target Capability Assessment

| Capability | Current | Target (v1) | Gap |
|------------|---------|-------------|-----|
| Multi-SOR ingest (canonical) | Email, POS, Finance partial | Email, POS, Finance, CRM, Payments full | CRM + Payments connectors |
| Auto-refresh OAuth | Done (Gmail/Outlook) | Extend to future OAuth SORs | Pattern reusable, low effort |
| Live query bypass | `live_inbox` shipped | Parallel `live_*` per SOR where feasible | Incremental |
| Primitives | None | Six primitives, full-stack | Major |
| Rule engine | None | 40–60 rules across canonical entities | Major |
| Visualisation | None | Six chart types, custom renderer | Major |
| Auto-dashboard | None | Synthesised per-SOR on connect | Major |
| Self-service drill / pin | None | Full | Major |

## A.5 Success Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| Time from SOR connect → first useful card | < 60 seconds | Product telemetry |
| p95 single-card latency (indexed) | < 2s | Runtime telemetry |
| p95 single-card latency (live) | < 5s | Runtime telemetry |
| Prescription dismiss-rate (rolling 14d) | < 30% | UI telemetry |
| Card visual-regression failures (CI) | 0 pre-merge | CI |
| LLM cost per active tenant-day | < $0.05 | Billing |
| Coverage telemetry: live → indexed fallback success | > 95% | Runtime |

---

# Phase B — Business Architecture

## B.1 Business Capability Map

```
Contra Analytical Platform
├── Connect & Sustain
│   ├── Connect SOR (OAuth / credentials)
│   ├── Add additional inbox / account
│   ├── Maintain OAuth health (auto-refresh, reconnect)
│   └── Disconnect & retain history
├── Observe
│   ├── Unified inbox (cross-SOR email)
│   ├── Live query (pre-index)
│   └── Indexed query (post-sync)
├── Analyse
│   ├── Trend / rank / distribution
│   ├── Anomaly / funnel / cohort
│   └── Cross-SOR composition
├── Prescribe
│   ├── Rule-driven recommendation
│   └── LLM wording tailoring
├── Present
│   ├── Auto-dashboard
│   ├── Ad-hoc chat
│   └── Drill / pin / export
└── Govern
    ├── Tenant isolation
    ├── Provenance & audit
    └── Architecture change management
```

## B.2 Value Streams

**Value Stream 1: "From connection to first insight"**

| Stage | Actor | Artifact | Success gate |
|-------|-------|----------|--------------|
| 1. Connect SOR | Tenant operator | OAuth token / credential row | Integration marked `isConnected` |
| 2. Live fetch | Agent | `live_*` tool result | Data returned within provider SLO |
| 3. Emit first card | Agent + Card Layer | Card object | Card validates, renders, carries provenance |
| 4. Surface prescription | Rule Engine + Tailorer | `Prescription[]` on Card | ≥ 1 prescription produced where rules exist |
| 5. User acts or dismisses | Tenant operator | Telemetry event | Event attributed to ruleId + cardId |

**Value Stream 2: "From ad-hoc question to pinned dashboard"**

| Stage | Actor | Artifact | Success gate |
|-------|-------|----------|--------------|
| 1. Ask question in chat | Operator | Utterance | Agent resolves to primitive set |
| 2. Primitive dispatch | Agent | Tool call | Valid input against tenant's metric enum |
| 3. Card emitted in chat | Agent | Card (inline) | Card renders; narrative+soWhat+prescriptions present |
| 4. Pin | Operator | DashboardCard row | Persisted with params |
| 5. Scheduled refresh | Platform | Updated Card | Card version preserved; cache invalidation correct |

## B.3 Business Services

| Service | Description | SLO |
|---------|-------------|-----|
| `connect.oauth` | Begin / complete OAuth for a provider | UI redirect < 500ms |
| `connect.reconnect` | Reauth an existing account | UI redirect < 500ms |
| `observe.inbox` | Unified live email across inboxes | p95 < 5s |
| `analyse.primitive` | Run one of six primitives | p95 < 2s (indexed) |
| `prescribe.rules` | Produce grounded prescriptions | +≤ 1.5s over card latency |
| `present.card` | Render card in UI | TTFB < 100ms after response |

## B.4 Organisational Roles (v1 single-architect, v2+ scaling)

| Role | v1 holder | v2 split |
|------|-----------|----------|
| Chief Architect | Travis | Chief Architect + Data Architect |
| Developer | Travis | Backend + Frontend + Agents |
| Data Owner (tenant-side) | Tenant primary user | Tenant admin role |
| Compliance Owner | Travis | Compliance / Legal |

---

# Phase C1 — Data Architecture

## C1.1 Information Model — Canonical Entities

Existing: `Email`, `Order`, `LineItem`, `Transaction`, `Account`, `Contact`, `Deal`, `Payment`, `Customer`.

Extension (added for analytics):

- `Metric` catalog — typed metric definitions per entity (§C1.2).
- `TimePoint`, `CohortGrid`, `Bin` — projection outputs (§C1.3).
- `Card` — output contract (§C2.3).
- `Rule`, `Prescription` — rule engine artifacts (§C2.4).

## C1.2 Metric Layer

Every canonical entity carries a **metric catalog**. Metrics are the noun vocabulary that primitives accept.

```ts
interface Metric<E> {
  id:         string;                      // "email.volume"
  entity:     keyof CanonicalEntities;     // "email"
  label:      string;
  unit:       'count' | 'currency' | 'percent' | 'duration' | 'rate';
  aggregate:  (rows: E[]) => number;
  filter?:    (row: E) => boolean;
  graphCypher?: (ctx: TenantCtx) => string;
  requiresEmbedding?: boolean;
}
```

Seed catalogs (v1):

- **Email** — volume, unread_rate, response_time_p50, thread_depth, reply_rate, senders_distinct, complaint_share.
- **Order** — revenue, ticket_avg, velocity, refund_rate, top_mix_share.
- **Transaction** — cash_flow, expense_ratio, ar_days, ap_days.
- **Deal** — pipeline_value, win_rate, stage_velocity, slip_rate.
- **Payment** — mrr, churn_proxy, refund_rate, chargeback_rate.

## C1.3 Projection Layer

Every canonical entity implements three projection APIs:

```ts
interface Projections<E> {
  timeSeries(tenant, metricId, granularity, window): Promise<TimePoint[]>;
  cohort(tenant, startingEvent, retainedMetric, buckets): Promise<CohortGrid>;
  distribution(tenant, metricId, binStrategy): Promise<Bin[]>;
  join(tenant, target: keyof CanonicalEntities, path: JoinPath): Promise<Row[]>;
}
```

Projection impls choose storage (Mongo aggregate vs FalkorDB traversal vs embedding filter). Primitives never know the store.

## C1.4 Master Data

| Master dataset | Location | Scope | Managed by |
|----------------|----------|-------|------------|
| Tenants (Persons) | `contra_system.persons` | Global | OAuth callback + onboarding |
| Email Account Registry | `contra_system.email_account_registry` | Global (uniqueness guard) | Email-account lifecycle |
| Connected Integrations | `contra_<tenant>.connected_integrations` | Per-tenant | Registry module |
| OAuth Tokens | `contra_<tenant>.oauth_tokens` | Per-tenant (encrypted) | Auth module |
| Canonical entities | `contra_<tenant>.<collection>` | Per-tenant | Connector sync |
| Embeddings | `contra_<tenant>.<collection>.embedding` + FalkorDB vector index | Per-tenant | Ingest writer |

## C1.5 Data Sovereignty & Retention

- **At-rest encryption**: OAuth tokens encrypted AES-256-GCM (keyed by server env var).
- **Tenant isolation**: DB-level (one Mongo DB per tenant, one FalkorDB graph per tenant).
- **Retention**: emails retained indefinitely by default even after inbox disconnect (AP-07 — audit trail). Tenant-initiated purge = explicit delete action, v2.
- **Locality**: current infra single-region. v2 multi-region requires Phase H review.
- **Encrypted transit**: all SOR APIs + LLM APIs via HTTPS. Internal hop from app → Mongo / FalkorDB TLS-secured in production.

## C1.6 Data Lineage

Every Card carries `provenance.sources: string[]` (which integrations contributed), `provenance.timeWindow`, `provenance.rowCount`. This provides end-to-end lineage at the output grain. Row-level lineage is out of v1 scope — targeted for v2 if regulatory requirements demand it.

---

# Phase C2 — Application Architecture

## C2.1 Application Layers

Strict stack; each layer only calls the one below:

```
UI Layer              dashboard │ chat │ drill │ export │ pin
Agent Layer           tool dispatch → primitive invocation
Card Layer            Card contract (only artifact across agent↔UI)
Rule Engine           Card → matched rules → prescription tailoring
Primitive Layer       six primitives, typed, composable
Projection Layer      time-series / cohort / distribution / join
Metric Layer          declared metrics per canonical entity
Canonical Layer       existing src/core/canonical/*
Storage               MongoDB / FalkorDB / embeddings
```

## C2.2 Primitive Layer — Locked at Six

| Primitive | Canonical question | Storage mix | Coverage |
|-----------|--------------------|-------------|----------|
| `trend` | How is X changing over time? | Mongo aggregate | live-ok |
| `rank` | Which entities are top/bottom by X? | Mongo aggregate | live-ok |
| `distribution` | How is X spread across the population? | Mongo aggregate | indexed-required |
| `anomaly` | What is unusual vs baseline? | Mongo + stats | indexed-required |
| `funnel` | Where do entities drop off? | Graph traversal | indexed-required |
| `cohort` | How does retention / behaviour evolve? | Graph + time join | indexed-required |

Uniform interface:

```ts
interface Primitive<I, O extends Card> {
  id: string;
  run(tenantId: string, input: I, ctx: PrimitiveCtx): Promise<O>;
  rules: RuleBinding[];
  costHint: 'cheap' | 'moderate' | 'expensive';
  coverageRequirement: CoverageSpec;
  fixtures: FixtureSet;
}
```

## C2.3 Card Contract

```ts
interface Card {
  id:        string;
  version:   1;
  kind:      'trend' | 'rank' | 'distribution' | 'anomaly' | 'funnel' | 'cohort'
           | 'tile' | 'composite' | 'error';
  title:     string;
  narrative: { headline: string; body: string; soWhat: string };
  prescriptions: Prescription[];
  vis: { spec: VisSpec; data: unknown[] };
  provenance: {
    sources: string[];
    timeWindow: { start: string; end: string };
    coverage: number;
    rowCount: number;
    primitive: string;
    params: Record<string, unknown>;
    generatedAt: string;
  };
  drillDown?: { primitive: string; params: Record<string, unknown> };
  compose?:   { children: Card[] };
  error?:     { code: string; message: string; recoverable: boolean };
}
```

## C2.4 Rule Engine

```
Card → ruleMatcher → [Rule[]] → tailorer (single LLM call) → Prescription[]
```

Rule shape (declarative, reviewed per-PR):

```ts
interface Rule<C extends Card> {
  id:        string;
  entity:    keyof CanonicalEntities;
  appliesTo: Primitive['id'][];
  condition: (card: C, ctx: RuleCtx) => boolean;
  produce:   (card: C, ctx: RuleCtx) => PrescriptionDraft;
  severity:  'info' | 'watch' | 'act';
}
```

Rules live next to their canonical entity (`src/analytics/rules/email.ts` etc.). Tailorer is a single constrained LLM call that adapts wording; result cached by `(ruleId, cardHash, tenantHash)`.

## C2.5 Visualisation Stack

Custom constrained JSON spec. Six chart types.

| Type | Primitives |
|------|-----------|
| `line` | trend |
| `bar` | rank, distribution (quantitative) |
| `donut` | distribution (categorical) |
| `tile` | headline KPIs on any primitive |
| `heatmap` | cohort |
| `funnel` | funnel |

Renderer `renderCard(card, el)`: single entry point. House typography, colour scale, animation baked into the renderer. Agent cannot override.

## C2.6 Agent Integration

- **Tools**: one per primitive + a `compose` tool for multi-card outputs.
- **Tool schemas** enforce per-tenant metric enums: agent never sees metrics from unconnected SORs.
- **System prompt** declares: output is always Cards; coverage < 0.5 triggers caveat; composition only when inherently multi-shape.
- **Drill-down**: UI sends `{ drillDown.primitive, zoomedParams }` back to agent; agent re-runs primitive at narrower scope.

## C2.7 UI Surfaces

| Surface | Audience | Rendering | Refresh |
|---------|----------|-----------|---------|
| Auto-dashboard | Tenant operator | Card list, drag-reorder | Scheduled per pinned card's `costHint` |
| Ad-hoc chat | Tenant operator | Inline cards | On demand |
| Drill / modal | Tenant operator | Single card in modal | On demand |
| Export | Tenant operator | JSON / CSV / PNG | On demand |
| Admin integrations modal | Tenant admin | Existing per-inbox UI | On demand |

## C2.8 Interfaces & APIs

| Endpoint | Purpose |
|----------|---------|
| `GET /api/accounts` | List connected inboxes |
| `POST /api/accounts/:id/reconnect` | Begin reauth |
| `POST /api/accounts/:id/resync` | Queue fresh sync |
| `DELETE /api/accounts/:id` | Disconnect (retain history) |
| `POST /api/chat` | SSE stream; agent emits Cards |
| `POST /api/cards/:id/pin` | Persist to dashboard |
| `GET /api/dashboard` | List pinned cards |
| `POST /api/dashboard/reorder` | Reorder pinned cards |
| `POST /api/cards/:id/drill` | Re-run primitive at narrower scope |
| `GET /api/cards/:id/export?fmt=json|csv|png` | Export |

## C2.9 Cross-SOR Compositions

Named orchestrations in `src/analytics/compositions/*.ts`. Compose primitives via declared joins. No new primitive surface.

- `contact_360(address)` — email volume trend + CRM stage rank + payment history trend.
- `customer_revenue_engagement` — Order × Email by Contact; distribution on revenue/engagement quadrants.
- `supplier_risk` — Invoice × Email × POS anomalies by vendor.

---

# Phase D — Technology Architecture

## D.1 Runtime Stack

| Layer | Technology | Rationale |
|-------|-----------|-----------|
| Language | TypeScript (Node 20+) | Existing codebase; type safety across primitive contracts |
| Web framework | Express | Existing; simple middleware model |
| Session | express-session + connect-mongo | Server-side sessions; required for OAuth nonces |
| Primary store | MongoDB (per-tenant DB) | Existing; flexible schema for canonical entities |
| Graph store | FalkorDB (per-tenant graph) | Existing; supports graph + vector index |
| Embeddings | Via OpenAI-compatible endpoint (configurable) | Decoupled provider |
| LLM | Anthropic Claude (Sonnet/Opus) | Existing |
| Rendering | Client-side TypeScript + D3 + Canvas | Visual control; bundle size |
| Build | tsx (dev), tsc (prod) | Existing |

## D.2 Data Store Topology

```
┌──────────────────────┐       ┌──────────────────────┐
│  contra_system       │       │  contra_<tenantId>   │  (per-tenant)
│  persons             │       │  email_accounts      │
│  email_account_reg.  │       │  oauth_tokens        │
│  sessions            │       │  connected_integr.   │
└──────────────────────┘       │  agent_configs       │
                                │  emails              │
                                │  orders, …           │
                                │  dashboard_cards     │  (new)
                                │  card_cache          │  (new)
                                └──────────────────────┘

FalkorDB per-tenant graph:
  (EmailAccount)-[:RECEIVED]->(Email)-[:FROM]->(Contact)
  (Email) has embedding vector index
  (analogous for Order, Deal, Payment as canonical entities land)
```

## D.3 External Integrations

| Provider | Purpose | Scopes / auth |
|----------|---------|---------------|
| Google (Gmail) | Email ingest + send | `gmail.readonly`, `gmail.send`, `offline_access` |
| Microsoft (Graph) | Outlook ingest + send | `Mail.Read`, `Mail.Send`, `offline_access` |
| Toast | POS orders + menu | API key |
| Restaurant365 | Finance | Username/password |
| Stripe / QuickBooks / HubSpot / Salesforce / Snowflake | (Future) | OAuth / API key |
| Anthropic | LLM inference | API key |
| Embedding provider | Vectors | API key |

## D.4 Deployment Topology (current + target)

```
v1 (current):           v2 target:
┌──────────────┐        ┌──────────────┐
│ Local Mac /  │        │ Cloud Run /  │
│ dev laptop   │        │ Fly.io       │
│ port 3200    │        │ multi-region │
└──────────────┘        └──────────────┘
       │                        │
       ▼                        ▼
 MongoDB + FalkorDB       Managed Mongo +
 local / docker           FalkorDB cluster
```

## D.5 Cache & Performance

| Cache | Key | TTL / Invalidation |
|-------|-----|-------------------|
| Card cache | (tenantId, primitiveId, paramsHash, dataVersion) | Invalidated on sync completion of touched entities; 60s for `live-ok` |
| Prescription tailoring | (ruleId, cardHash, tenantHash) | 24h |
| Embedding query | (tenantId, normalized query) | 15 min |
| Metric projection | (tenantId, entity, metricId, window) | Invalidated on sync completion |

Targets: ≥ 70% tailorer cache hit in steady state; ≥ 50% card cache hit on dashboard refresh cycles.

## D.6 Observability

| Signal | Source | Destination |
|--------|--------|-------------|
| Primitive latency | Runtime timer | Structured log + metric |
| Card dismiss-rate | UI telemetry | Metric per ruleId + primitiveId |
| Tailorer cost | LLM response metadata | Cost ledger per tenant per day |
| Refresh failures | Sync worker | Error log + `needsReauth` flag |
| Coverage ratio | Primitive ctx | Tagged on every Card produced |

v1: structured JSON logs + file sinks. v2: metrics exporter (Prometheus / OTLP) + dashboard.

## D.7 Security

| Control | Mechanism |
|---------|-----------|
| Tenant isolation | DB-per-tenant; tenantId from server session only |
| At-rest secrets | AES-256-GCM for OAuth tokens |
| Session security | Signed session cookies; secure + httpOnly in prod |
| CSRF on OAuth | Server-side nonce in `pendingOAuth` (already implemented) |
| Cross-tenant email takeover | Global `email_account_registry` unique index (already implemented) |
| Rate limits (future) | Per-tenant quota on primitive invocations |

---

# Phase E — Opportunities & Solutions

## E.1 Solution Building Blocks

Each SBB maps to one or more ABBs in Phase C2. Columns: **Status** (existing / new), **Phase-F Work Package** (WP-#).

| SBB | ABB(s) implemented | Status | WP |
|-----|-------------------|--------|-----|
| Card renderer core (line + tile) | Card Layer, Vis Layer (subset) | new | WP-1 |
| Metric catalogs — Email, Order | Metric Layer | new | WP-2 |
| Time-series projection | Projection Layer | new | WP-2 |
| Primitive: `trend` | Primitive Layer | new | WP-3 |
| Rule engine + tailorer | Rule Engine | new | WP-4 |
| Email + Order rule sets | Rule Engine (content) | new | WP-4 |
| Primitives: `rank`, `anomaly` + `bar`, `heatmap` renderers | Primitive + Vis | new | WP-5 |
| Dashboard surface + auto-synth | UI Layer | new | WP-6 |
| Primitives: `distribution`, `funnel`, `cohort` + graph projections | Primitive + Projection | new | WP-7 |
| Cross-SOR compositions | Application Layer | new | WP-8 |
| OAuth auto-refresh & per-inbox reconnect | Connect capability | **existing** | — |
| `live_inbox` live tool | Observe capability | **existing** | — |
| Email reply w/ threaded send | Observe capability | **existing** | — |

## E.2 Transition Architectures

Three interim states between current and target.

```
Current (T0) ── WP-1..3 ──▶ T1 (First-card proof) ── WP-4..5 ──▶ T2 (Prescriptive v1) ── WP-6..8 ──▶ Target (Full ADF v1)
```

| Transition | Exit criteria |
|------------|---------------|
| T1 — First-card proof | `trend` primitive end-to-end; one rendered Card in chat; manual prescription wording |
| T2 — Prescriptive v1 | Rule engine live; three primitives (`trend`, `rank`, `anomaly`); email + order rules; chat surface only |
| Target v1 | Six primitives; dashboard; auto-synth on connect; cross-SOR compositions |

## E.3 Gap Analysis Summary

| Capability | Source of gap | Mitigation |
|-----------|---------------|-----------|
| Metric catalogs | Net new | WP-2 ships catalogs for 2 entities; remaining entities in WP-5/7 |
| Rule engine | Net new | WP-4 deliverable; fixture + eval harness in same WP |
| Custom renderer | Build-vs-buy tradeoff | Custom chosen for visual ceiling — see ADR-0001 |
| Cross-SOR joins | Existing `accountId`/`Contact` FKs sufficient | Declarative join paths in WP-7 projection work |

---

# Phase F — Migration Planning

## F.1 Work Packages

| WP | Name | Scope | Dependencies | Effort |
|----|------|-------|--------------|--------|
| WP-1 | Card renderer core | Card types, vis spec types, `line` + `tile` renderers, empty/loading/error states, export, chat integration | — | 1 wk |
| WP-2 | Metric + projection layer (Email + Order) | Metric catalogs + time-series projection + tests | — | 1 wk |
| WP-3 | Primitive: trend | `trend` impl, agent tool binding, one rule, fixtures | WP-1, WP-2 | 1 wk |
| WP-4 | Rule engine + 10 rules | Engine, tailorer, eval, email + order rules | WP-3 | 1 wk |
| WP-5 | `rank`, `anomaly`, `bar`, `heatmap` | Two primitives + two chart types + rules | WP-4 | 1 wk |
| WP-6 | Dashboard surface | Dashboard page, pin-from-chat, auto-synth on connect, scheduled refresh | WP-5 | 1 wk |
| WP-7 | `distribution`, `funnel`, `cohort` + graph projections | Final primitives, graph impl, donut + funnel renderers | WP-6 | 1 wk |
| WP-8 | Cross-SOR compositions | `contact_360`, `customer_revenue_engagement`, `supplier_risk` | WP-7 | 1 wk |

Sequential effort: ~8 weeks single-architect. Parallelisable effort (v2+ team): WP-1 + WP-2 run in parallel; WP-5 splits front/backend.

## F.2 Risk Register

| ID | Risk | Likelihood | Impact | Mitigation | Owner |
|----|------|-----------|--------|-----------|-------|
| R-01 | Primitive surface creep past six | High | High — erodes quality invariant | Phase H review required for expansion; ADR needed | Architect |
| R-02 | Vis spec drift (agent produces unrenderable specs) | Medium | High | Constrained spec + JSON-schema validation at Card boundary | Architect |
| R-03 | Tailorer cost spike | Medium | Medium | Cache by `(ruleId, cardHash)`; budget alert per tenant | Architect |
| R-04 | Refresh token revocation storm (mass reauth) | Low | Medium | `needsReauth` UI handles gracefully; backfill queue | Architect |
| R-05 | Projection layer unable to serve sub-2s p95 | Medium | High | Pre-aggregated rollups per entity; async cache warm | Architect |
| R-06 | Rule false-positive dismiss rate > 50% | Medium | Medium | Eval gates per rule; 14d rolling telemetry alert; rule retirement pathway | Architect |
| R-07 | Canonical schema churn mid-build | Medium | High | Additive-only changes; entity version bumps; migration doc | Architect |
| R-08 | LLM provider outage | Medium | Medium | Tailorer cache fallback; rule produces raw draft if LLM unavailable | Architect |
| R-09 | Cross-tenant data leak via shared cache | Low | Catastrophic | Cache keys always include `tenantId`; compliance test in CI | Architect |
| R-10 | Dashboard auto-synth picks wrong primitives | Medium | Medium | Auto-synth is user-editable; dismissed cards retrain defaults | Architect |

## F.3 Investment Model

| Phase | Effort (person-weeks) | LLM cost impact (Δ$/tenant/day steady) |
|-------|----------------------|----------------------------------------|
| WP-1..3 (T1) | 3 | +0.003 |
| WP-4..5 (T2) | 2 | +0.015 |
| WP-6..8 (Target) | 3 | +0.020 |
| Steady state | — | ~0.04 |

Target at §A.5: < $0.05/active tenant-day. Budget retained.

---

# Phase G — Implementation Governance

## G.1 Compliance Review Gates

Every WP passes four gates before merge:

| Gate | Reviews |
|------|---------|
| **G-A Principle compliance** | All 10 principles re-evaluated against WP deliverables |
| **G-B Type & contract** | Card schema validation; primitive interface conformance; metric catalog typed |
| **G-C Test & evaluation** | Primitive fixtures pass; card snapshots match; rule eval rubric ≥ threshold |
| **G-D Telemetry & cost** | Emits mandated observability; cost projection within budget |

## G.2 Architecture Contract Template

Each WP gets a contract in `docs/architecture/contracts/WP-NN.md`:

1. Scope (ABBs / SBBs delivered)
2. Principle applicability matrix (AP-01..AP-10 × ✓/N/A)
3. Interfaces introduced or modified
4. Success metrics (tie to §A.5)
5. Risks introduced (update §F.2)
6. Review gates satisfied (G-A..G-D sign-off)

## G.3 Automated Compliance in CI

| Check | Mechanism |
|-------|----------|
| Card schema validation | JSON-schema validator against every Card emitted by fixtures |
| Visual regression | PNG snapshot diff for each rendered chart type |
| Rule eval | LLM-graded rubric on rule fixture set; threshold alert |
| Type conformance | `tsc --noEmit` (existing) |
| Tenant-cache-key lint | Grep / AST check: cache-key constructors include `tenantId` |
| Principle AP-01 | AST check: primitive files may not import from `integrations/connectors/*` |

## G.4 Architecture Decision Records (ADRs)

ADR-0001 slots in the repository at first merge:

> **ADR-0001**: Custom constrained visualisation spec over Vega-Lite.
> **Status**: Accepted.
> **Context**: Visual polish is a first-order requirement (§A.2 driver 4).
> **Decision**: Implement a constrained JSON spec + custom D3/Canvas renderer for six chart types.
> **Consequences**: ~1 week of renderer work; predictable visual quality; agent cannot produce inconsistent chart output.

Subsequent ADRs: primitive-count lock (ADR-0002), rule authoring location (ADR-0003), tenant-custom metric deferral (ADR-0004).

---

# Phase H — Architecture Change Management

## H.1 Change Triggers

A change-management cycle is triggered by any of:

1. Request to add/remove a primitive.
2. Canonical schema breaking change.
3. New SOR whose shape resists existing canonical entities.
4. Persistent SLO breach (§A.5 metrics off-target two consecutive weeks).
5. Compliance or regulatory requirement change.
6. Visual stack re-evaluation (ADR revision).

## H.2 Change Assessment Process

```
Trigger ──▶ Impact assessment (1 ADR draft)
            │
            ├─ Affects principles?          → Preliminary Phase review
            ├─ Affects Phase B/C/D only?    → targeted phase re-entry
            ├─ Affects migration plan?      → Phase F revision
            └─ Affects governance?          → Phase G gates update

Assessment ──▶ Architecture Board decision ──▶ ADR merged (Accepted / Rejected / Superseded)
```

## H.3 Release Cadence

- **Minor (Card fields, new rules, new metrics)**: rolling merges, no release ceremony.
- **Major (new primitive, canonical schema change)**: versioned release with migration note and eval-suite re-baseline.
- **Breaking (Card v1 → v2, principle revision)**: deprecation window ≥ 30 days; migration scripts required.

---

# Requirements Management — Cross-phase

## R.1 Requirements Repository

Three levels:

- **Strategic requirements** (§A.2 drivers, §A.5 metrics) — durable; changes via Phase H.
- **Functional requirements** (per WP) — in each WP Architecture Contract (§G.2).
- **Non-functional requirements** (SLOs in §B.3, security in §D.7, coverage in §C1, principles in §P.3) — enforced in CI compliance gates (§G.3).

## R.2 Traceability Matrix (Strategic → SBB)

| Strategic driver | Capability | SBB(s) |
|------------------|-----------|--------|
| Time-to-value (§A.2 #1) | Observe → Live query | `live_inbox` (existing) + WP-3 `trend` on live-ok |
| SOR diversity (§A.2 #2) | Canonical-first | Metric catalogs (WP-2), primitive surface (WP-3..7), compositions (WP-8) |
| Prescriptive not descriptive (§A.2 #3) | Prescribe | Rule engine (WP-4), rule sets (WP-4, WP-5, WP-7) |
| Visual trust (§A.2 #4) | Present | Custom renderer (WP-1), chart-type expansion (WP-5, WP-7) |
| Operator economics (§A.2 #5) | Govern → Cost control | Cache strategy (§D.5), tailorer cache (§C2.4) |

## R.3 Requirement ↔ Principle Cross-Check

Every strategic requirement maps to at least one architecture principle. Every principle is consumed by at least one requirement. (Matrix maintained in the repository; not reproduced inline here for brevity.)

---

# Appendices

## Appendix I — Glossary

See Document Conventions (front matter).

## Appendix II — Current-State Implementation Index

| Subsystem | File(s) | Status |
|-----------|---------|--------|
| OAuth auto-refresh | `src/core/oauth-refresh.ts` | Done |
| Email account registry | `src/core/email-accounts.ts`, `src/core/db/mongo.ts` | Done |
| State-aware OAuth callback | `src/core/auth.ts` | Done |
| Per-inbox reconnect UI | `public/app.js`, `public/style.css` | Done |
| Gmail connector (read + send) | `src/integrations/connectors/gmail/index.ts` | Done |
| Outlook connector (read) | `src/integrations/connectors/outlook/index.ts` | Done |
| Live inbox tool | `src/agents/live-email.ts` | Done |
| Canonical entities | `src/core/canonical/*.ts` | Done |
| Agent loop + tool dispatch | `src/agents/loop.ts`, `src/agents/tools.ts` | Done |
| Analytical primitives | `src/analytics/primitives/*.ts` | **Planned — WP-3+** |
| Rule engine | `src/analytics/rules/*.ts` | **Planned — WP-4** |
| Card renderer | `public/cards/*` | **Planned — WP-1** |

## Appendix III — Non-Goals (v1)

- Multi-user-per-tenant with RBAC.
- Tenant-authored custom metrics, rules, or primitives.
- Real-time streaming analytics.
- Write-back beyond email reply.
- Open-ended visualisation freestyling.

---

**End of Architecture Definition Document.**
