/**
 * Restaurant365 connector — initial sync
 * R365 REST API → CanonicalTransaction + CanonicalAccount → MongoDB + FalkorDB
 *
 * Graph built:
 *   (Account)-[:HAS_TRANSACTION]->(Transaction)
 */

import { integrationsCol } from '../../../core/db/mongo.js';
import { graphWrite } from '../../../core/db/graph.js';
import { ingestBatch, type CypherOp } from '../../../core/ingest/writer.js';
import type { CanonicalTransaction, CanonicalAccount, TransactionType, AccountType } from '../../../core/canonical/finance.js';
import { emailsCol } from '../../../core/db/mongo.js';
import type { Db } from 'mongodb';

// ---------------------------------------------------------------------------
// R365 API
// ---------------------------------------------------------------------------

async function r365Auth(subdomain: string, username: string, password: string): Promise<string> {
  const res = await fetch(`https://${subdomain}.restaurant365.net/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`R365 auth failed: ${res.status}`);
  const data = await res.json() as any;
  return data.token ?? data.access_token;
}

async function r365Get(path: string, token: string, subdomain: string): Promise<any> {
  const res = await fetch(`https://${subdomain}.restaurant365.net/api${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) throw new Error(`R365 API ${res.status} on ${path}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Transform helpers
// ---------------------------------------------------------------------------

function normaliseAccountType(raw: string): AccountType {
  const lower = raw.toLowerCase();
  if (lower.includes('asset'))     return 'asset';
  if (lower.includes('liabilit'))  return 'liability';
  if (lower.includes('equity'))    return 'equity';
  if (lower.includes('revenue') || lower.includes('income')) return 'revenue';
  return 'expense';
}

function normaliseTransactionType(raw: string): TransactionType {
  const lower = raw.toLowerCase();
  if (lower.includes('invoice'))   return 'invoice';
  if (lower.includes('payment'))   return 'payment';
  if (lower.includes('journal'))   return 'journal_entry';
  if (lower.includes('credit'))    return 'credit_memo';
  if (lower.includes('bill'))      return lower.includes('payment') ? 'bill_payment' : 'bill';
  if (lower.includes('expense'))   return 'expense';
  if (lower.includes('deposit'))   return 'deposit';
  if (lower.includes('transfer'))  return 'transfer';
  return 'journal_entry';
}

function transformAccount(raw: any): CanonicalAccount {
  return {
    accountId:      String(raw.id ?? raw.accountId),
    source:         'r365',
    name:           raw.name ?? raw.accountName ?? '',
    code:           raw.number ?? raw.code ?? null,
    type:           normaliseAccountType(raw.accountType ?? raw.type ?? ''),
    subtype:        raw.accountSubType ?? null,
    parentId:       raw.parentId ? String(raw.parentId) : null,
    description:    raw.description ?? null,
    currentBalance: raw.balance ?? raw.currentBalance ?? 0,
    currency:       'USD',
    isActive:       raw.isActive ?? raw.active ?? true,
    syncedAt:       new Date(),
  };
}

function transformTransaction(raw: any): CanonicalTransaction {
  const amount = Math.abs(raw.amount ?? raw.totalAmount ?? 0);
  const debit  = raw.debit  ?? (raw.amount > 0 ? raw.amount : 0);
  const credit = raw.credit ?? (raw.amount < 0 ? Math.abs(raw.amount) : 0);

  return {
    transactionId: String(raw.id ?? raw.transactionId),
    source:        'r365',
    type:          normaliseTransactionType(raw.transactionType ?? raw.type ?? ''),
    date:          new Date(raw.date ?? raw.transactionDate),
    postingDate:   raw.postingDate ? new Date(raw.postingDate) : null,
    period:        raw.period ?? null,
    amount,
    debit:         Math.round(debit  * 100) / 100,
    credit:        Math.round(credit * 100) / 100,
    currency:      'USD',
    accountId:     String(raw.accountId ?? raw.account?.id),
    accountName:   raw.accountName ?? raw.account?.name ?? '',
    accountCode:   raw.accountNumber ?? raw.account?.number ?? null,
    offsetAccountId: raw.offsetAccountId ? String(raw.offsetAccountId) : null,
    reference:     raw.referenceNumber ?? raw.reference ?? null,
    description:   raw.description ?? raw.memo ?? null,
    memo:          raw.memo ?? null,
    partyId:       raw.vendorId ?? raw.customerId ?? null,
    partyName:     raw.vendorName ?? raw.customerName ?? null,
    partyType:     raw.vendorId ? 'vendor' : (raw.customerId ? 'customer' : null),
  };
}

// ---------------------------------------------------------------------------
// FalkorDB relationships
// ---------------------------------------------------------------------------

function transactionRelationships(tx: CanonicalTransaction): CypherOp[] {
  const ops: CypherOp[] = [{
    cypher: `MATCH (a:Account {accountId: $accountId}), (t:Transaction {transactionId: $transactionId})
             MERGE (a)-[:HAS_TRANSACTION]->(t)`,
    params: { accountId: tx.accountId, transactionId: tx.transactionId },
  }];

  if (tx.debit > 0) {
    ops.push({
      cypher: `MATCH (a:Account {accountId: $accountId}), (t:Transaction {transactionId: $transactionId})
               MERGE (t)-[:DEBITS]->(a)`,
      params: { accountId: tx.accountId, transactionId: tx.transactionId },
    });
  }
  if (tx.credit > 0) {
    ops.push({
      cypher: `MATCH (a:Account {accountId: $accountId}), (t:Transaction {transactionId: $transactionId})
               MERGE (t)-[:CREDITS]->(a)`,
      params: { accountId: tx.accountId, transactionId: tx.transactionId },
    });
  }

  return ops;
}

function transactionEmbeddingText(tx: CanonicalTransaction): string {
  return [
    `Type: ${tx.type}`,
    `Date: ${tx.date.toISOString().slice(0, 10)}`,
    `Amount: $${tx.amount.toFixed(2)}`,
    `Account: ${tx.accountName}${tx.accountCode ? ` (${tx.accountCode})` : ''}`,
    tx.partyName ? `Party: ${tx.partyName} (${tx.partyType})` : null,
    tx.description ? `Description: ${tx.description}` : null,
    tx.reference ? `Ref: ${tx.reference}` : null,
  ].filter(Boolean).join(' | ');
}

// ---------------------------------------------------------------------------
// Tenant collection helper (mirrors toast connector)
// ---------------------------------------------------------------------------

async function tenantCollection(tenantId: string, collection: string) {
  const mongo = await import('../../../core/db/mongo.js');
  const col   = await mongo.emailsCol(tenantId);
  const db: Db = (col as any).s?.db ?? (col as any).db;
  return db.collection(collection);
}

// ---------------------------------------------------------------------------
// Main sync entry point
// ---------------------------------------------------------------------------

export async function syncR365(
  tenantId: string,
  limit = 100,
): Promise<{ written: number; embedded: number }> {
  const col  = await integrationsCol(tenantId);
  const intg = await col.findOne({ integrationId: 'r365' });
  if (!intg?.config) throw new Error('R365 credentials not configured');

  const { username, password, subdomain } = intg.config as {
    username: string;
    password: string;
    subdomain: string;
  };

  if (!username || !password || !subdomain) {
    throw new Error('R365 config missing username, password, or subdomain');
  }

  const token = await r365Auth(subdomain, username, password);

  // Fetch chart of accounts
  const accountsRaw = await r365Get('/accounts?pageSize=200', token, subdomain)
    .catch(() => ({ value: [] }));
  const accounts: CanonicalAccount[] = (accountsRaw.value ?? accountsRaw ?? [])
    .map(transformAccount);

  // Write accounts to MongoDB + FalkorDB
  const accountCol = await tenantCollection(tenantId, 'accounts');
  if (accounts.length > 0) {
    await ingestBatch(accountCol, {
      tenantId,
      collection: 'accounts',
      records:    accounts,
      toMongoDoc:  r => ({ ...r }),
      toGraphNode: r => ({
        accountId: r.accountId,
        name:      r.name,
        code:      r.code,
        type:      r.type,
        source:    r.source,
      }),
    });
    console.log(`[r365] Synced ${accounts.length} accounts`);
  }

  // Fetch recent transactions
  const txRaw = await r365Get(`/transactions?pageSize=${limit}&orderby=date+desc`, token, subdomain)
    .catch(() => ({ value: [] }));
  const transactions: CanonicalTransaction[] = (txRaw.value ?? txRaw ?? [])
    .slice(0, limit)
    .map(transformTransaction);

  if (transactions.length === 0) return { written: accounts.length, embedded: 0 };

  const txCol = await tenantCollection(tenantId, 'transactions');
  const { written, embedded } = await ingestBatch(txCol, {
    tenantId,
    collection:      'transactions',
    records:         transactions,
    toMongoDoc:      r => ({ ...r }),
    toGraphNode:     r => ({
      transactionId: r.transactionId,
      source:        r.source,
      type:          r.type,
      date:          r.date.toISOString(),
      amount:        r.amount,
      debit:         r.debit,
      credit:        r.credit,
      accountId:     r.accountId,
      accountName:   r.accountName,
      partyName:     r.partyName,
      partyType:     r.partyType,
    }),
    toEmbeddingText: transactionEmbeddingText,
    buildCypher:     transactionRelationships,
  });

  console.log(`[r365] ${written} transactions, ${embedded} embedded`);
  return { written: accounts.length + written, embedded };
}
