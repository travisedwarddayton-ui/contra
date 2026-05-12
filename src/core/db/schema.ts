/**
 * Cross-database entity schema
 *
 * Each entry defines the canonical shape for one entity across both stores:
 *
 *   mongoCollection  — collection in the per-tenant MongoDB database
 *   mongoKey         — primary key field in MongoDB
 *   graphLabel       — FalkorDB node label
 *   graphKey         — FK property on the node  ← equals mongoKey value
 *
 * CONTRACT: the value stored in graphKey IS the MongoDB document's mongoKey.
 * Write order: MongoDB first → FalkorDB using the same ID value.
 * To hydrate a full record: graph node graphKey → MongoDB findOne({ mongoKey }).
 *
 * Adding a new entity here automatically provisions the right indexes in both
 * databases via initTenantMongoDb() and initTenantGraph().
 */

export interface EntitySchema {
  name: string;
  mongoCollection: string;
  mongoKey: string;
  graphLabel: string;
  graphKey: string;
  /** Extra MongoDB indexes beyond the PK */
  mongoIndexes?: Array<{ fields: Record<string, 1 | -1>; unique?: boolean }>;
  /** Whether this entity gets a 512-dim cosine vector index in FalkorDB */
  vectorEmbedding?: boolean;
  /** Extra FalkorDB property indexes beyond graphKey */
  graphIndexes?: string[];
}

export const ENTITIES: EntitySchema[] = [

  // ── Platform ────────────────────────────────────────────────────────────────

  {
    name: 'EmailAccount',
    mongoCollection: 'email_accounts',
    mongoKey: 'accountId',
    graphLabel: 'EmailAccount',
    graphKey: 'accountId',
    mongoIndexes: [
      { fields: { address: 1 }, unique: true },
    ],
  },
  {
    name: 'OAuthToken',
    // Tokens are MongoDB-only — no graph node (never store secrets in graph)
    mongoCollection: 'oauth_tokens',
    mongoKey: 'accountId',
    graphLabel: 'EmailAccount',   // shares the EmailAccount node, no new node
    graphKey: 'accountId',
    mongoIndexes: [],
  },
  {
    name: 'Integration',
    mongoCollection: 'connected_integrations',
    mongoKey: 'integrationId',
    graphLabel: 'Integration',
    graphKey: 'integrationId',
    mongoIndexes: [],
  },
  {
    name: 'AgentConfig',
    mongoCollection: 'agent_configs',
    mongoKey: 'agentId',
    graphLabel: 'Agent',
    graphKey: 'agentId',
    mongoIndexes: [
      { fields: { active: 1 } },
    ],
  },

  // ── Email (Gmail, Outlook) ──────────────────────────────────────────────────

  {
    name: 'Email',
    mongoCollection: 'emails',
    mongoKey: 'messageId',
    graphLabel: 'Email',
    graphKey: 'messageId',
    mongoIndexes: [
      { fields: { accountId: 1, receivedAt: -1 } },
      { fields: { threadId: 1 } },
      { fields: { fromAddress: 1 } },
    ],
    vectorEmbedding: true,
  },
  {
    name: 'Contact',
    mongoCollection: 'contacts',
    mongoKey: 'address',
    graphLabel: 'Contact',
    graphKey: 'address',
    mongoIndexes: [
      { fields: { domain: 1 } },
      { fields: { lastSeenAt: -1 } },
    ],
  },

  // ── Calendar (Google Calendar, MS Calendar) ─────────────────────────────────

  {
    // Shape: src/core/canonical/calendar.ts CanonicalCalendarEvent.
    // Identity: eventId = `<source>:<calendarId>:<providerEventId>`.
    name: 'CalendarEvent',
    mongoCollection: 'calendar_events',
    mongoKey: 'eventId',
    graphLabel: 'CalendarEvent',
    graphKey: 'eventId',
    mongoIndexes: [
      { fields: { accountId: 1, startsAt: -1 } },
      { fields: { startsAt: -1 } },                  // "next event" / today's lookups
      { fields: { source: 1, startsAt: -1 } },
      { fields: { iCalUID: 1 } },                    // cross-calendar dedup
      { fields: { recurringEventId: 1 } },           // walk a series
    ],
    vectorEmbedding: true,
    graphIndexes: ['accountId', 'startsAt'],
  },

  // ── POS (Toast, Square, Clover) ─────────────────────────────────────────────

  {
    name: 'Location',
    mongoCollection: 'locations',
    mongoKey: 'locationId',
    graphLabel: 'Location',
    graphKey: 'locationId',
    mongoIndexes: [
      { fields: { source: 1 } },
    ],
  },
  {
    name: 'Order',
    mongoCollection: 'orders',
    mongoKey: 'orderId',
    graphLabel: 'Order',
    graphKey: 'orderId',
    mongoIndexes: [
      { fields: { locationId: 1, openedAt: -1 } },
      { fields: { businessDate: -1 } },
      { fields: { voided: 1 } },
    ],
    vectorEmbedding: true,
    graphIndexes: ['locationId', 'businessDate'],
  },
  {
    name: 'OrderItem',
    mongoCollection: 'order_items',
    mongoKey: 'itemId',
    graphLabel: 'OrderItem',
    graphKey: 'itemId',
    mongoIndexes: [
      { fields: { orderId: 1 } },
      { fields: { locationId: 1, name: 1 } },
    ],
    graphIndexes: ['orderId'],
  },

  // ── Finance (R365, QuickBooks, Xero) ────────────────────────────────────────

  {
    name: 'Account',
    mongoCollection: 'accounts',
    mongoKey: 'accountId',
    graphLabel: 'Account',
    graphKey: 'accountId',
    mongoIndexes: [
      { fields: { code: 1 } },
      { fields: { type: 1 } },
    ],
  },
  {
    // Finance-source transactions (holded, r365, quickbooks, xero).
    // Shape: src/core/canonical/finance.ts CanonicalTransaction.
    // Stripe payments live in the separate `payments` collection (payments.ts).
    name: 'Transaction',
    mongoCollection: 'transactions',
    mongoKey: 'transactionId',
    graphLabel: 'Transaction',
    graphKey: 'transactionId',
    mongoIndexes: [
      { fields: { date: -1 } },
      { fields: { source: 1, date: -1 } },        // "stripe charges last week"
      { fields: { direction: 1, date: -1 } },     // "income last 7d"
      { fields: { source: 1, type: 1, date: -1 } }, // narrowest common query
      { fields: { partyId: 1, date: -1 } },       // "transactions with this customer"
      { fields: { status: 1 } },
      // Email DAG γ — needed for invoice-number → transaction match
      // when cross-linking an email body's regex-extracted reference
      // back to the transaction that closes the loop.
      { fields: { reference: 1 } },
    ],
    vectorEmbedding: true,
    graphIndexes: ['source', 'date', 'direction'],
  },
  {
    // Counterparty for transactions — Stripe customer / Holded contact / R365
    // vendor / etc. NOT the same as `Contact` (email-address-keyed). This is
    // the "who" of a CanonicalTransaction.
    name: 'Party',
    mongoCollection: 'parties',
    mongoKey: 'partyId',
    graphLabel: 'Party',
    graphKey: 'partyId',
    mongoIndexes: [
      { fields: { source: 1 } },
      { fields: { email: 1 } },
      { fields: { lastSeenAt: -1 } },
      { fields: { kind: 1 } },
    ],
    graphIndexes: ['source'],
  },
  {
    name: 'JournalEntry',
    mongoCollection: 'journal_entries',
    mongoKey: 'entryId',
    graphLabel: 'JournalEntry',
    graphKey: 'entryId',
    mongoIndexes: [
      { fields: { date: -1 } },
      { fields: { status: 1 } },
    ],
  },

  // ── Email DAG α (intent layer over :Email) ─────────────────────────────────
  //
  // Travis 2026-05-12 directive: "plan the world class DAG for email".
  // Soft-node intent layer extracted from email by Claude into FalkorDB:
  // commitments (promises made/received), questions (asked but
  // unanswered), action items (spawned tasks). Each node carries
  // provenance back to the source :Email via edges in the graph.
  //
  // Mongo persistence here is for durability + replay; the agent's
  // primary query surface is the FalkorDB graph (one Cypher walk
  // answers "who's waiting on me?" without 50 Mongo round-trips).

  {
    name: 'Thread',
    mongoCollection: 'threads',
    mongoKey: 'threadId',
    graphLabel: 'Thread',
    graphKey: 'threadId',
    mongoIndexes: [
      { fields: { lastActivityAt: -1 } },
      { fields: { topicId: 1 } },
    ],
    graphIndexes: ['lastActivityAt'],
  },
  {
    name: 'Commitment',
    mongoCollection: 'commitments',
    mongoKey: 'commitmentId',
    graphLabel: 'Commitment',
    graphKey: 'commitmentId',
    mongoIndexes: [
      { fields: { status: 1, dueAt: 1 } },           // "open commitments due this week"
      { fields: { direction: 1, status: 1 } },       // outbound/inbound × open/met/missed
      { fields: { counterpartyAddress: 1, dueAt: 1 } },
      { fields: { sourceMessageId: 1 } },
    ],
    graphIndexes: ['status', 'direction'],
  },
  {
    name: 'Question',
    mongoCollection: 'questions',
    mongoKey: 'questionId',
    graphLabel: 'Question',
    graphKey: 'questionId',
    mongoIndexes: [
      { fields: { status: 1, askedAt: -1 } },
      { fields: { askedByAddress: 1, status: 1 } },
      { fields: { sourceMessageId: 1 } },
    ],
    graphIndexes: ['status'],
  },
  {
    name: 'ActionItem',
    mongoCollection: 'action_items',
    mongoKey: 'actionId',
    graphLabel: 'ActionItem',
    graphKey: 'actionId',
    mongoIndexes: [
      { fields: { status: 1, dueAt: 1 } },
      { fields: { ownedByMe: 1, status: 1 } },
      { fields: { sourceMessageId: 1 } },
    ],
    graphIndexes: ['status', 'ownedByMe'],
  },

  // ── Calendar DAG (WeekPlan — the engineered week) ──────────────────────────
  //
  // Travis 2026-05-12 directive: "the AI is not engineering my calendar,
  // rather it's just adding more and more stuff without any logic". The
  // WeekPlan is the explicit DAG the planner produces BEFORE any
  // calendar write. Calendar events are projections of plan.blocks.
  //
  // One row per (tenantId, weekStartISO) — the latest builtAt wins as
  // the working plan; older rows stay for audit. Status flips
  // 'proposed' → 'applied' when the agent writes blocks to Google
  // Calendar; older plans for the same week flip to 'superseded'.

  {
    name: 'WeekPlan',
    mongoCollection: 'week_plans',
    mongoKey: 'planId',
    graphLabel: 'WeekPlan',
    graphKey: 'planId',
    mongoIndexes: [
      { fields: { weekStartISO: 1, builtAt: -1 } }, // "latest plan for this week"
      { fields: { status: 1, weekStartISO: -1 } },  // "active plans"
      { fields: { builtAt: -1 } },
    ],
    graphIndexes: ['status', 'weekStartISO'],
  },

  // ── Email DAG β (cluster + project + relationship layer) ──────────────────
  //
  // Travis 2026-05-12 directive: phase β of the email DAG. Layered atop α's
  // soft-node intent layer, this layer clusters :Thread nodes into :Topic
  // nodes by centroid similarity (voyage-3-lite embeddings), promotes
  // long-running heavyweight topics to :Project nodes, and tracks per-
  // counterparty :Relationship intensity (active/cooling/dormant). The
  // EmailClusterGraph (src/agents/email/cluster-graph.ts) is the writer;
  // the Gmail MCP β query tools (query_projects, query_active_relationships,
  // query_dormant_relationships, query_topic_summary) are the readers.
  //
  // Edge alphabet added in β:
  //   (:Thread)-[:IN_TOPIC]->(:Topic)
  //   (:Topic)-[:PROMOTED_TO]->(:Project)
  //   (:Thread)-[:IN_PROJECT]->(:Project)
  //   (:Contact)-[:HAS_RELATIONSHIP_WITH]->(:Relationship)

  {
    name: 'Topic',
    mongoCollection: 'topics',
    mongoKey: 'topicId',
    graphLabel: 'Topic',
    graphKey: 'topicId',
    mongoIndexes: [
      { fields: { lastActivityAt: -1 } },
      { fields: { messageCount: -1 } },
      { fields: { promoted: 1, lastActivityAt: -1 } }, // "promoted topics view"
      { fields: { participantCount: -1, lastActivityAt: -1 } },
    ],
    vectorEmbedding: true,                            // centroid lives in graph
    graphIndexes: ['promoted', 'lastActivityAt'],
  },
  {
    name: 'Project',
    mongoCollection: 'projects',
    mongoKey: 'projectId',
    graphLabel: 'Project',
    graphKey: 'projectId',
    mongoIndexes: [
      { fields: { status: 1, lastActivityAt: -1 } },  // "active projects"
      { fields: { topicId: 1 }, unique: true },       // a topic promotes to ≤1 project
      { fields: { lastActivityAt: -1 } },
    ],
    graphIndexes: ['status', 'lastActivityAt'],
  },
  {
    name: 'Relationship',
    mongoCollection: 'relationships',
    mongoKey: 'relationshipId',
    graphLabel: 'Relationship',
    graphKey: 'relationshipId',
    mongoIndexes: [
      { fields: { counterpartyAddress: 1 }, unique: true }, // one row per counterparty
      { fields: { status: 1, lastActivityAt: -1 } }, // "active relationships"
      { fields: { lastActivityAt: -1 } },
      { fields: { totalCount: -1 } },                // top correspondents
    ],
    graphIndexes: ['status', 'counterpartyAddress'],
  },

  // ── Messaging (WhatsApp Business Cloud API) ─────────────────────────────────
  //
  // Travis 2026-05-12 directive: "create a whatsApp integration... messages
  // get logged into a whatsapp table in the user database." Per-tenant
  // `whatsapp_messages` collection mirrors the Email entity shape — one row
  // per message, indexed by chat partner + timestamp, with vector embedding
  // for semantic recall via voyage-3-lite (comms category, not finance).

  {
    name: 'WhatsAppMessage',
    mongoCollection: 'whatsapp_messages',
    mongoKey: 'messageId',          // WhatsApp wamid (or local UUID for outbound stubs)
    graphLabel: 'WhatsAppMessage',
    graphKey: 'messageId',
    mongoIndexes: [
      { fields: { chatId: 1, sentAt: -1 } },        // thread view
      { fields: { sentAt: -1 } },                   // recent inbox
      { fields: { fromPhone: 1, sentAt: -1 } },     // per-contact history
      { fields: { direction: 1, sentAt: -1 } },     // inbound vs outbound
      { fields: { status: 1 } },                    // sent/delivered/read/failed
    ],
    vectorEmbedding: true,
    graphIndexes: ['chatId', 'sentAt'],
  },

  // ── CRM (Salesforce, HubSpot) ────────────────────────────────────────────────

  {
    name: 'CRMAccount',
    mongoCollection: 'crm_accounts',
    mongoKey: 'accountId',
    graphLabel: 'CRMAccount',
    graphKey: 'accountId',
    mongoIndexes: [
      { fields: { domain: 1 } },
      { fields: { ownerId: 1 } },
    ],
  },
  {
    name: 'CRMContact',
    mongoCollection: 'crm_contacts',
    mongoKey: 'contactId',
    graphLabel: 'CRMContact',
    graphKey: 'contactId',
    mongoIndexes: [
      { fields: { email: 1 } },
      { fields: { accountId: 1 } },
    ],
  },
  {
    name: 'Deal',
    mongoCollection: 'crm_deals',
    mongoKey: 'dealId',
    graphLabel: 'Deal',
    graphKey: 'dealId',
    mongoIndexes: [
      { fields: { accountId: 1 } },
      { fields: { stage: 1 } },
      { fields: { ownerId: 1 } },
      { fields: { closeDate: 1 } },
    ],
    vectorEmbedding: true,
    graphIndexes: ['accountId', 'stage'],
  },
  {
    name: 'Activity',
    mongoCollection: 'crm_activities',
    mongoKey: 'activityId',
    graphLabel: 'Activity',
    graphKey: 'activityId',
    mongoIndexes: [
      { fields: { dealId: 1 } },
      { fields: { accountId: 1 } },
      { fields: { completedAt: -1 } },
    ],
  },

  // ── Payments (Stripe) ────────────────────────────────────────────────────────

  {
    name: 'PaymentCustomer',
    mongoCollection: 'payment_customers',
    mongoKey: 'customerId',
    graphLabel: 'PaymentCustomer',
    graphKey: 'customerId',
    mongoIndexes: [
      { fields: { email: 1 } },
    ],
  },
  {
    name: 'Payment',
    mongoCollection: 'payments',
    mongoKey: 'paymentId',
    graphLabel: 'Payment',
    graphKey: 'paymentId',
    mongoIndexes: [
      { fields: { customerId: 1 } },
      { fields: { status: 1 } },
      { fields: { createdAt: -1 } },
    ],
    graphIndexes: ['customerId'],
  },
  {
    name: 'Subscription',
    mongoCollection: 'payment_subscriptions',
    mongoKey: 'subscriptionId',
    graphLabel: 'Subscription',
    graphKey: 'subscriptionId',
    mongoIndexes: [
      { fields: { customerId: 1 } },
      { fields: { status: 1 } },
    ],
    graphIndexes: ['customerId'],
  },
];

// ---------------------------------------------------------------------------
// Runtime collections — per-tenant Mongo, NO graph node
//
// These are workflow / system state collections that live alongside the
// canonical ENTITIES in each tenant's database. They never get a FalkorDB
// node — they are not domain data.
//
// Adding a new entry here makes initTenantMongoDb provision the indexes
// automatically on next tenant create.
// ---------------------------------------------------------------------------

export interface RuntimeCollectionSchema {
  name: string;
  collection: string;
  /** Indexes to create. Use unique:true sparingly — most runtime tables benefit from compound non-unique indexes. */
  indexes: Array<{ fields: Record<string, 1 | -1>; unique?: boolean }>;
  description: string;
}

export const RUNTIME_COLLECTIONS: RuntimeCollectionSchema[] = [
  {
    name: 'LangGraphCheckpoints',
    collection: 'langgraph_checkpoints',
    description: 'LangGraph state snapshots written by MongoDBSaver. One row per checkpoint per thread.',
    indexes: [
      { fields: { thread_id: 1, checkpoint_id: -1 } },
      { fields: { thread_id: 1, checkpoint_ns: 1 } },
    ],
  },
  {
    name: 'LangGraphWrites',
    collection: 'langgraph_writes',
    description: 'LangGraph pending-writes table — barrier between nodes for resumability.',
    indexes: [
      { fields: { thread_id: 1, checkpoint_id: 1, task_id: 1, idx: 1 } },
    ],
  },
  {
    name: 'TenantAgents',
    collection: 'tenant_agents',
    description: 'Domain agents enabled for the tenant + per-agent config (schedule, channels, approval thresholds).',
    indexes: [
      { fields: { agentId: 1 }, unique: true },
      { fields: { active: 1 } },
    ],
  },
  {
    name: 'BullMQJobsAudit',
    collection: 'bullmq_jobs_audit',
    description: 'Audit trail of BullMQ job runs — correlates jobId to the LangGraph thread_id it invoked + outcome.',
    indexes: [
      { fields: { jobId: 1 }, unique: true },
      { fields: { enqueuedAt: -1 } },
      { fields: { agentId: 1, integrationId: 1 } },
    ],
  },
  {
    // Email DAG γ — denormalised lookup table for cross-graph edges.
    // The authoritative store is FalkorDB; this collection mirrors the
    // edges so the agent can answer "what does this email link to?" /
    // "what emails link to this event/transaction?" without writing
    // Cypher in tool implementations.
    name: 'EmailLinks',
    collection: 'email_links',
    description: 'Mirror of (:Email)-[:REFERENCES_*]->(:CalendarEvent|:Transaction) edges. One row per edge. Keyed by composite (messageId, targetKind, targetId).',
    indexes: [
      { fields: { messageId: 1, targetKind: 1 } },
      { fields: { targetKind: 1, targetId: 1 } }, // "emails for this event"
      { fields: { sourceThreadId: 1, targetKind: 1 } },
      { fields: { createdAt: -1 } },
    ],
  },
  {
    name: 'Cards',
    collection: 'cards',
    description: 'AP-03 single-output Cards emitted by domain agents. Per-tenant; queried by UI for the dashboard timeline.',
    indexes: [
      { fields: { cardId: 1 }, unique: true },
      { fields: { 'provenance.emittedAt': -1 } },
      { fields: { kind: 1, 'provenance.emittedAt': -1 } },
      // Reverse-lookup: "which Cards used this source?" — supports drill-down + AP-07 audit
      { fields: { 'provenance.sources': 1, 'provenance.emittedAt': -1 } },
    ],
  },
];

// ---------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------

export function schemaByCollection(collection: string): EntitySchema | undefined {
  return ENTITIES.find(e => e.mongoCollection === collection);
}

export function schemaByLabel(label: string): EntitySchema | undefined {
  return ENTITIES.find(e => e.graphLabel === label);
}

export function runtimeCollectionByName(name: string): RuntimeCollectionSchema | undefined {
  return RUNTIME_COLLECTIONS.find(c => c.collection === name);
}
