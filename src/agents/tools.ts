import type { Tool } from '../core/types.js';
import { emailsCol, getTenantDb } from '../core/db/mongo.js';
import { graphQuery } from '../core/db/graph.js';
import { generateQueryEmbedding } from '../core/embeddings.js';
import { liveInbox } from './live-email.js';

// ---------------------------------------------------------------------------
// Tool definitions per integration
// ---------------------------------------------------------------------------

const EMAIL_TOOLS: Tool[] = [
  {
    name: 'live_inbox',
    description:
      'Fetch emails LIVE from every connected inbox (Gmail + Outlook) via the provider APIs, aggregated and sorted newest first. ' +
      'Use this for freshness (today, this hour), unread triage, literal-term queries, or when the user just connected an inbox and the historical sync has not finished. ' +
      'Supports provider-native search syntax (e.g. `from:bob@acme.com subject:invoice`, `has:attachment`). ' +
      'Does NOT do semantic search — for conceptual queries use search_emails once the inbox is indexed.',
    input_schema: {
      type: 'object',
      properties: {
        query:       { type: 'string',  description: 'Optional search string. Gmail search syntax works; Outlook treats it as free-text full-text search.' },
        limit:       { type: 'number',  description: 'Max messages to return overall (default 15, max 25)' },
        unread_only: { type: 'boolean', description: 'Only return unread emails' },
        since_days:  { type: 'number',  description: 'Restrict to the last N days. e.g. 1 for today, 7 for a week.' },
      },
      required: [],
    },
  },
  {
    name: 'get_recent_emails',
    description: 'Fetch the most recent emails from the INDEXED store (only available once sync has imported them). Prefer live_inbox for fresh/just-connected inboxes.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of emails to return (default 20, max 50)' },
        unread_only: { type: 'boolean', description: 'Only return unread emails' },
      },
      required: [],
    },
  },
  {
    name: 'search_emails',
    description: 'Semantic search across all emails. Use natural language — finds emails by meaning, not just keywords.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language search query e.g. "invoices from suppliers", "urgent customer complaints"' },
        limit: { type: 'number', description: 'Number of results to return (default 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_email_stats',
    description: 'Summary statistics about the inbox — total count, unread count, top senders, label breakdown.',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_emails_from',
    description: 'Get all emails from a specific sender address or domain.',
    input_schema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Email address or domain e.g. "john@acme.com" or "acme.com"' },
        limit: { type: 'number', description: 'Number of emails to return (default 20)' },
      },
      required: ['address'],
    },
  },
  {
    name: 'get_email_body',
    description: 'Read the full body of a specific email by messageId. Use this when you need the complete content to understand context, draft a reply, or assess urgency.',
    input_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'The messageId of the email to read' },
      },
      required: ['message_id'],
    },
  },
];

const POS_TOOLS: Tool[] = [
  {
    name: 'get_sales_summary',
    description: 'Get sales summary for a date or date range — revenue, order count, tips, discounts per location.',
    input_schema: {
      type: 'object',
      properties: {
        business_date: { type: 'string', description: 'YYYYMMDD or YYYY-MM-DD. Omit for today.' },
        location_id: { type: 'string', description: 'Filter to a specific location. Omit for all.' },
      },
      required: [],
    },
  },
  {
    name: 'get_top_items',
    description: 'Get best-selling menu items by quantity or revenue.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of items to return (default 10)' },
        business_date: { type: 'string', description: 'Filter by date YYYYMMDD. Omit for all-time.' },
      },
      required: [],
    },
  },
  {
    name: 'search_orders',
    description: 'Semantic search across orders. Examples: "large group dine-in orders", "high-tip weekend orders".',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language description of orders to find' },
        limit: { type: 'number', description: 'Number of results (default 10)' },
      },
      required: ['query'],
    },
  },
];

const FINANCE_TOOLS: Tool[] = [
  {
    name: 'get_recent_transactions',
    description: 'Get recent financial transactions from the chart of accounts.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of transactions (default 20)' },
        type: { type: 'string', description: 'Filter by type: invoice, payment, journal_entry, expense, etc.' },
        account_name: { type: 'string', description: 'Filter by account name' },
      },
      required: [],
    },
  },
  {
    name: 'get_account_balances',
    description: 'Get current balances for all accounts in the chart of accounts.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Filter by account type: asset, liability, equity, revenue, expense' },
      },
      required: [],
    },
  },
];

// ---------------------------------------------------------------------------
// Tool registry — integration slug → tool array
// ---------------------------------------------------------------------------

const TOOLS_BY_INTEGRATION: Record<string, Tool[]> = {
  gmail:   EMAIL_TOOLS,
  outlook: EMAIL_TOOLS,
  toast:   POS_TOOLS,
  r365:    FINANCE_TOOLS,
};

export function getToolsForIntegrations(integrationIds: string[]): Tool[] {
  const seen = new Set<string>();
  const tools: Tool[] = [];
  for (const id of integrationIds) {
    for (const tool of TOOLS_BY_INTEGRATION[id] ?? []) {
      if (!seen.has(tool.name)) {
        seen.add(tool.name);
        tools.push(tool);
      }
    }
  }
  return tools;
}

// ---------------------------------------------------------------------------
// Tool executor
// ---------------------------------------------------------------------------

export async function executeTool(
  toolName: string,
  input: Record<string, any>,
  tenantId: string,
  _personId?: string,
): Promise<any> {
  switch (toolName) {

    // ── Email tools ──────────────────────────────────────────────────────────

    case 'live_inbox': {
      const result = await liveInbox(tenantId, {
        query:       input.query,
        limit:       input.limit,
        unread_only: input.unread_only,
        since_days:  input.since_days,
      });
      return result;
    }

    case 'get_recent_emails': {
      const col = await emailsCol(tenantId);
      const limit = Math.min(input.limit ?? 20, 50);
      const filter: any = {};
      if (input.unread_only) filter.isRead = false;
      const emails = await col
        .find(filter, {
          projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                        snippet: 1, receivedAt: 1, isRead: 1, isStarred: 1, labels: 1 },
          sort: { receivedAt: -1 },
          limit,
        })
        .toArray();
      return { count: emails.length, emails };
    }

    case 'search_emails': {
      const limit = input.limit ?? 10;
      try {
        const queryVec = await generateQueryEmbedding(input.query);
        const results = await graphQuery<any>(
          tenantId,
          `CALL db.idx.vector.queryNodes('Email', 'embedding', $k, vecf32($vec))
           YIELD node, score
           RETURN node.messageId AS messageId, node.subject AS subject,
                  node.fromAddress AS fromAddress, node.snippet AS snippet,
                  node.receivedAt AS receivedAt, score
           ORDER BY score DESC`,
          { k: limit, vec: queryVec },
        );
        if (results.length > 0) return { count: results.length, results };
      } catch (_) {
        // Vector index not ready — fall back to text search
      }
      // Fallback: MongoDB regex search on subject + snippet
      const col = await emailsCol(tenantId);
      const rx = new RegExp(input.query.split(' ').join('|'), 'i');
      const emails = await col
        .find(
          { $or: [{ subject: rx }, { snippet: rx }, { fromAddress: rx }] },
          { projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, snippet: 1, receivedAt: 1 }, limit },
        )
        .toArray();
      return { count: emails.length, results: emails };
    }

    case 'get_email_stats': {
      const col = await emailsCol(tenantId);
      const [total, unread, starred] = await Promise.all([
        col.countDocuments(),
        col.countDocuments({ isRead: false }),
        col.countDocuments({ isStarred: true }),
      ]);
      const topSenders = await col
        .aggregate([
          { $group: { _id: '$fromAddress', count: { $sum: 1 }, name: { $first: '$fromName' } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ])
        .toArray();
      return { total, unread, starred, topSenders };
    }

    case 'get_emails_from': {
      const col = await emailsCol(tenantId);
      const limit = input.limit ?? 20;
      const filter = input.address.includes('@')
        ? { fromAddress: input.address.toLowerCase() }
        : { fromAddress: new RegExp(`@${input.address.replace('.', '\\.')}$`, 'i') };
      const emails = await col
        .find(filter, {
          projection: { _id: 0, messageId: 1, subject: 1, snippet: 1, receivedAt: 1, isRead: 1 },
          sort: { receivedAt: -1 },
          limit,
        })
        .toArray();
      return { count: emails.length, emails };
    }

    case 'get_email_body': {
      const col = await emailsCol(tenantId);
      const email = await col.findOne(
        { messageId: input.message_id },
        { projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                        toAddresses: 1, receivedAt: 1, bodyText: 1, snippet: 1, labels: 1 } },
      );
      if (!email) return { error: `Email not found: ${input.message_id}` };
      // Truncate body to 4000 chars to stay within context limits
      if (email.bodyText && email.bodyText.length > 4000) {
        email.bodyText = email.bodyText.slice(0, 4000) + '\n[truncated]';
      }
      return email;
    }

    // ── POS tools ────────────────────────────────────────────────────────────

    case 'get_sales_summary': {
      const db = await getTenantDb(tenantId);
      const ordersCol = db.collection('orders');
      const filter: any = { voided: false };
      if (input.business_date) {
        filter.businessDate = parseInt(input.business_date.replace(/-/g, ''), 10);
      }
      if (input.location_id) filter.locationId = input.location_id;
      const summary = await ordersCol
        .aggregate([
          { $match: filter },
          {
            $group: {
              _id: '$locationId',
              orders: { $sum: 1 },
              totalRevenue: { $sum: '$totalAmount' },
              netRevenue: { $sum: '$netRevenue' },
              totalTips: { $sum: '$tipAmount' },
              totalDiscounts: { $sum: '$discountAmount' },
              avgOrderValue: { $avg: '$totalAmount' },
            },
          },
          { $sort: { netRevenue: -1 } },
        ])
        .toArray();
      return { summary };
    }

    case 'get_top_items': {
      const db = await getTenantDb(tenantId);
      const itemsCol = db.collection('order_items');
      const filter: any = { voided: false };
      if (input.business_date) filter.businessDate = parseInt(input.business_date.replace(/-/g, ''), 10);
      const items = await itemsCol
        .aggregate([
          { $match: filter },
          { $group: { _id: '$name', category: { $first: '$category' }, totalQty: { $sum: '$quantity' }, totalRevenue: { $sum: '$totalPrice' } } },
          { $sort: { totalQty: -1 } },
          { $limit: input.limit ?? 10 },
        ])
        .toArray();
      return { items };
    }

    case 'search_orders': {
      const limit = input.limit ?? 10;
      try {
        const queryVec = await generateQueryEmbedding(input.query);
        const results = await graphQuery<any>(
          tenantId,
          `CALL db.idx.vector.queryNodes('Order', 'embedding', $k, vecf32($vec))
           YIELD node, score
           RETURN node.orderId AS orderId, node.openedAt AS openedAt,
                  node.totalAmount AS totalAmount, node.diningOption AS diningOption, score
           ORDER BY score DESC`,
          { k: limit, vec: queryVec },
        );
        return { count: results.length, results };
      } catch (_) {
        return { error: 'Order search not available — no data synced yet' };
      }
    }

    // ── Finance tools ────────────────────────────────────────────────────────

    case 'get_recent_transactions': {
      const db = await getTenantDb(tenantId);
      const txCol = db.collection('transactions');
      const filter: any = {};
      if (input.type) filter.type = input.type;
      if (input.account_name) filter.accountName = new RegExp(input.account_name, 'i');
      const txs = await txCol
        .find(filter, {
          projection: { _id: 0, transactionId: 1, type: 1, date: 1, amount: 1, debit: 1, credit: 1, accountName: 1, description: 1, partyName: 1 },
          sort: { date: -1 },
          limit: input.limit ?? 20,
        })
        .toArray();
      return { count: txs.length, transactions: txs };
    }

    case 'get_account_balances': {
      const db = await getTenantDb(tenantId);
      const accountsCol = db.collection('accounts');
      const filter: any = { isActive: true };
      if (input.type) filter.type = input.type;
      const accounts = await accountsCol
        .find(filter, { projection: { _id: 0, accountId: 1, name: 1, code: 1, type: 1, currentBalance: 1 }, sort: { type: 1, name: 1 } })
        .toArray();
      return { count: accounts.length, accounts };
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}
