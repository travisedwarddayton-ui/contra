---
brick: data-model-multitenancy
type: ABB (Architecture Building Block)
status: Active
related:
  - ADR 0001 (Agentic Integration via LangGraph + mcporter + OpenClaw-channels)
  - ADF §P.3 AP-02 (Tenant isolation at the DB boundary)
  - ADF §P.3 AP-09 (Declarative over imperative)
date: 2026-05-07
---

# Data Model — Multi-Tenancy

## Purpose

This brick defines the per-tenant isolation contract across **every datastore Contra uses**. It is the load-bearing implementation of AP-02. Any Phase E work package that introduces a new datastore must extend this brick (Phase H).

## Tenancy axis

One tenant per `Person.tenantId` (UUID v4). `tenantId` is established at first sign-in (`src/core/tenant.ts:createTenant`) and is **immutable for the lifetime of the tenant**. There is no concept of cross-tenant access; every tenant is its own data island.

`tenantId` flows from the user's session at API entry. **No code path accepts `tenantId` from a request body, a tool call result, or another agent's response.** Inside a LangGraph state graph, `tenantId` lives in the typed state object and is read-only inside nodes.

## Per-datastore isolation

| Datastore | Isolation primitive | Naming | Provisioned by | Index strategy |
|---|---|---|---|---|
| **MongoDB** (state, business data, LangGraph checkpoints) | Separate logical database per tenant | `contra_<tenantId_with_underscores>` | `initTenantMongoDb(tenantId)` in `src/core/db/mongo.ts` | `ENTITIES` + `RUNTIME_COLLECTIONS` arrays drive indexes; `initTenantMongoDb` reads both |
| **FalkorDB** (graph: relations, embeddings, vector search) | Separate graph per tenant | `db_<tenantId_with_underscores>` | `initTenantGraph(tenantId)` in `src/core/db/graph.ts` | `ENTITIES` array drives node-label indexes + vector indexes |
| **Redis** (BullMQ queues, ephemeral cache, rate-limit counters) | **Shared instance, per-tenant key prefix** — see "Redis isolation" below | All keys: `tenant:<tenantId>:…` | `initTenantRedis(tenantId)` in `src/core/db/redis.ts` (registers a watch-key for visibility; no actual Redis-side database is created since Redis logical DBs cap at 16) | Keys are namespaced; BullMQ `prefix` option ensures queue names are tenant-scoped |
| **System Mongo DB** (cross-tenant: persons, sessions, registry) | Single `contra_system` DB, never per-tenant | `contra_system` | `ensureIndexes()` at startup | `personsCol`, `email_account_registry`, sessions (used by express-session) |
| **Filesystem** (mcporter config, encrypted-at-rest credentials) | Separate directory per tenant | `/var/contra/tenants/<tenantId>/mcporter.json` | Created lazily on first integration connect; encrypted with `ENCRYPTION_KEY` | N/A — single file, encrypted-at-rest |

## Redis isolation — why prefix, not separate DBs

Travis's instruction was "create new databases for each new tenant for each of the databases we are using." Redis is the one store where this is **literally impossible at scale**:

- Redis logical databases are numbered `SELECT 0..15`, hard cap of 16. Won't serve more than 16 tenants.
- Per-tenant Redis instances are operationally infeasible at SMB scale (hundreds of small Redis servers).
- The industry-standard isolation primitive for Redis is **key prefixing** (`tenant:<id>:…`). BullMQ supports this natively via the `prefix` option on `Queue` and `Worker`.

The prefix gives us the same isolation semantics — no operation can read or write keys outside the tenant's prefix without explicitly constructing a different prefix string, and constructing one requires having a different `tenantId` value, which only the API entry layer supplies. This is structurally equivalent to the Mongo per-DB boundary.

If at scale we determine prefix isolation is insufficient (e.g. for noisy-neighbour reasons), the next step is a **fleet of Redis instances with consistent-hashing** at the client. This stays a deferred decision (no current need; v1 sizing is ~100 tenants).

## Per-tenant Mongo collections

The schema is split into two arrays in `src/core/db/schema.ts`:

### `ENTITIES` — domain data (canonical entities)

These are the SOR-shaped canonical objects (Email, Order, Transaction, Deal, Payment, …). They get:
- Per-tenant Mongo collection (PK index + declared indexes)
- Per-tenant FalkorDB node label (FK index, plus vector index when `vectorEmbedding: true`)

### `RUNTIME_COLLECTIONS` — workflow / system state, Mongo-only

LangGraph checkpoint storage and any other Mongo-only runtime state. Never gets a FalkorDB node. Indexes:

| Collection | Purpose | Indexes |
|---|---|---|
| `langgraph_checkpoints` | LangGraph state snapshots written by `MongoDBSaver` (one row per checkpoint per thread) | `{thread_id: 1, checkpoint_id: -1}` (composite); `{thread_id: 1, checkpoint_ns: 1}` |
| `langgraph_writes` | Pending writes table (LangGraph's barrier between nodes) | `{thread_id: 1, checkpoint_id: 1, task_id: 1, idx: 1}` |
| `tenant_agents` | Which domain agents are enabled for the tenant + per-agent config (schedule, channel destinations, approval thresholds) | `{agentId: 1}` (unique) |
| `tenant_channels` | Channel bindings — `{ channel: 'whatsapp', channelAccount: '+34...', verifiedAt: ... }` — used by OpenClaw inbound webhook to resolve `channelAccount` → `tenantId` | `{channel: 1, channelAccount: 1}` (unique compound) |
| `bullmq_jobs_audit` | Optional audit log of scheduled job runs (correlation: jobId → graph run thread_id → outcome) | `{jobId: 1}`, `{enqueuedAt: -1}` |

`tenant_channels` is the index Contra reads on inbound channel webhooks to determine which tenant a message belongs to. Its uniqueness across tenants is enforced **at the global/system level** — the same WhatsApp number cannot belong to two tenants. So `tenant_channels` is actually a **system-DB collection**, not per-tenant. Adjusted below.

## Adjusted system-DB collections

The system DB (`contra_system`) holds anything that is necessarily cross-tenant lookup:

| Collection | Purpose |
|---|---|
| `persons` | Tenant identity (`{tenantId, personId, primaryEmail, …}`) — existing |
| `email_account_registry` | Address → tenantId index — existing |
| `tenant_channels` | Channel binding → tenantId resolution. Globally unique on `{channel, channelAccount}`. |
| `sessions` | express-session store — existing |

## LangGraph thread_id contract

Every LangGraph invocation is bound to a thread. The thread_id format is **structural**:

```
tenant:<tenantId>:agent:<agentId>:thread:<threadId>
                                          ^^^^^^^^^
                                          per-conversation or per-flow uuid
```

- The `tenant:<id>:` prefix is **load-bearing**: the MongoDBSaver checkpointer queries by `thread_id`, so a misconstructed prefix would either fail to find state (safe) or — only if attacker-controlled — read another tenant's state.
- Code never constructs the prefix from caller-supplied strings. The prefix builder is a single typed function in `src/core/agents/thread-id.ts` (TBD in Phase 0) that takes a `tenantId: TenantId` branded type plus an `agentId: AgentId` branded type, both established at API entry from session.
- The branded types prevent `tenantId` from being passed in from a tool result, an LLM output, or downstream-agent state.

This is the Phase 0 spike's load-bearing test: invoke `stripe-agent.summarize_charges` for two different tenants on the same Express process, **interleaved**, and verify each gets only its own charges. Failure of this test invalidates rev-4.

## Filesystem layout per tenant

```
/var/contra/tenants/<tenantId>/
  └─ mcporter.json    ← {servers: {...}, oauthTokens: {...}}
                        encrypted-at-rest with ENCRYPTION_KEY
                        chmod 0600, owned by Contra service account
```

That is the entire per-tenant filesystem footprint. No agent code, no taskflow.db, no logs (logs are centralized).

When a tenant is deleted (out of scope for v1, listed as deferred), the directory is `rm -rf`'d after a configurable retention window.

## Workflow construction principle

> **Every multi-step or stateful workflow in Contra is authored as a LangGraph `StateGraph`.**

This applies to:

| Workflow class | Author as | Triggered by |
|---|---|---|
| **Integration `connect`** (auth, tool discovery, persist grants) | `src/agents/<provider>/graph.ts` exporting `connectGraph` | Express handler `POST /api/integrations/:id/connect` |
| **Integration `refresh`** (scheduled sync) | Same module, `refreshGraph` | BullMQ job (cron-style schedule) |
| **Integration `reauth`** (token expired, re-prompt user) | Same module, `reauthGraph` | BullMQ retry on 401 from any tool call |
| **Integration `summarize_*`, `list_*`** (callable subgraphs) | Same module, exported subgraphs | Domain agents via subgraph invocation |
| **Domain agent workflows** (cashflow, supplier-billing, prep-list, inbox-triage) | `src/agents/<domain>/graph.ts` | Express handler, BullMQ scheduled job, or channel webhook |
| **Onboarding flow** (org profile, integration picks, first-card) | `src/agents/onboarding/graph.ts` | Express handler |
| **Channel inbound** (a tenant DMs `@stripe` on WhatsApp) | A general `channel-router` graph that delegates to the right agent | `POST /api/channels/inbound` from OpenClaw |

**Anti-pattern: ad-hoc TypeScript orchestration with state held in local variables.** If the work has more than one step, more than one external call, or a need for resumability/retry/audit, it's a LangGraph `StateGraph`. Single-call request handlers (e.g. `GET /api/cards/:id`) remain plain Express handlers.

## Reference workflow shape

Every LangGraph state graph in Contra adheres to this pattern:

```typescript
// src/agents/<name>/graph.ts
import { StateGraph, Annotation, END, START } from '@langchain/langgraph';
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import { getTenantDb } from '../../core/db/mongo.js';
import type { TenantId, AgentId } from '../../core/types.js';

// State is typed and tenantId is required.
export const State = Annotation.Root({
  tenantId: Annotation<TenantId>,
  // ... other state fields
});

const graph = new StateGraph(State)
  .addNode('fetch', async (state) => { /* uses state.tenantId */ })
  .addNode('canonicalize', async (state) => { /* emits canonical entities */ })
  .addEdge(START, 'fetch')
  .addEdge('fetch', 'canonicalize')
  .addEdge('canonicalize', END);

// Per-tenant checkpointer — bound at invocation time, not module load
export async function compileFor(tenantId: TenantId) {
  const db = await getTenantDb(tenantId);
  const checkpointer = new MongoDBSaver({ client: db.client, dbName: db.databaseName });
  return graph.compile({ checkpointer });
}

// Standard invocation
export async function invoke(tenantId: TenantId, agentId: AgentId, input: ...) {
  const compiled = await compileFor(tenantId);
  const thread_id = buildThreadId({ tenantId, agentId, threadId: uuidv4() });
  return compiled.invoke(input, { configurable: { thread_id } });
}
```

Three load-bearing properties:
1. **Checkpointer is bound to the tenant DB**, never to system DB. State physically cannot leak.
2. **`thread_id` includes `tenant:<id>:`** so any cross-tenant query (e.g. an admin tool) is structurally visible.
3. **`tenantId` is in state, not arguments.** Nodes read it from `state.tenantId`, never construct it from external input.

## Tenant lifecycle

| Event | What happens | Files touched |
|---|---|---|
| **Create** (first OAuth sign-in) | `createTenant()` → `initTenantMongoDb` + `initTenantGraph` + `initTenantRedis` (registers BullMQ prefix marker). **All three databases provisioned synchronously before sign-in completes.** | `tenant.ts`, `mongo.ts`, `graph.ts`, `redis.ts` |
| **Connect integration** | Integration agent's `connect` graph runs; mcporter config materialised at `/var/contra/tenants/<id>/mcporter.json`; `connected_integrations` row written; first BullMQ refresh job scheduled | mcporter, BullMQ, Mongo |
| **Disconnect integration** | `connected_integrations` row deleted; mcporter config entry removed; BullMQ jobs for that integration drained | mcporter, BullMQ, Mongo |
| **Delete tenant** (deferred to v2) | Mongo DB dropped; FalkorDB graph dropped; Redis keys with `tenant:<id>:*` deleted (`SCAN + DEL`); filesystem `rm -rf`'d; system-DB rows deleted | All datastores |

## Verification — auditing tenant isolation

A successful Phase 0 spike implements `scripts/audit-tenant-isolation.ts`:

```
1. Pick two tenant IDs (T1, T2)
2. Connect Stripe for both (fixture sandbox keys)
3. Invoke stripe-agent.summarize_charges interleaved (concurrent on the same Express replica)
4. Assert: T1's result rows have only T1's charges
5. Assert: T1's mcporter.json never read T2's tokens (audit log)
6. Assert: LangGraph checkpoint for T1's invocation lives in contra_T1, not contra_T2
7. Assert: BullMQ keys created during the run all start with tenant:T1:
8. Assert: T2's data identical isolation
9. Reverse roles, repeat
```

This script becomes a CI gate. Any work package that introduces a new datastore extends the audit script.

## Capacity considerations

At v1 sizing (~100 tenants, ~30 DAU peak):
- Mongo: 100 logical DBs in one cluster — well below Mongo's recommended ~10 000 ceiling per cluster.
- FalkorDB: 100 graphs in one instance — fine.
- Redis: 1 shared instance, ~100 prefix namespaces, BullMQ load determined by integration count × refresh cadence (see ADR §"scheduled-refresh caveat").
- Filesystem: 100 directories on one volume. Negligible.

Phase H ADRs to expect at scale:
- Mongo cluster sharding by `tenantId` hash (~10 k tenants)
- Redis fleet with consistent hashing (~5 k tenants if BullMQ load is heavy)
- Cross-region tenant placement (compliance-driven)

## Open questions for follow-up bricks

- **Backup / restore granularity.** Per-tenant point-in-time restore. Mongo Atlas supports it natively at DB level; FalkorDB and Redis backup story TBD.
- **GDPR export / delete.** Per-tenant data export needs to walk all four datastores. Belongs in a separate `data-portability` brick.
- **Audit log retention.** `bullmq_jobs_audit` retention policy + redaction. Belongs in `compliance-audit` brick.
- **Encryption-at-rest beyond mcporter.json.** Mongo and FalkorDB encryption-at-rest is operator-level (cluster config), not application-level. Document in deploy contract.
