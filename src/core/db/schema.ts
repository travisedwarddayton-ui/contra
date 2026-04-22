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
    name: 'Transaction',
    mongoCollection: 'transactions',
    mongoKey: 'transactionId',
    graphLabel: 'Transaction',
    graphKey: 'transactionId',
    mongoIndexes: [
      { fields: { accountId: 1, date: -1 } },
      { fields: { date: -1 } },
      { fields: { type: 1 } },
      { fields: { partyId: 1 } },
    ],
    vectorEmbedding: true,
    graphIndexes: ['accountId', 'date'],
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
// Lookup helpers
// ---------------------------------------------------------------------------

export function schemaByCollection(collection: string): EntitySchema | undefined {
  return ENTITIES.find(e => e.mongoCollection === collection);
}

export function schemaByLabel(label: string): EntitySchema | undefined {
  return ENTITIES.find(e => e.graphLabel === label);
}
