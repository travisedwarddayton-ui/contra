/**
 * Canonical Finance schema
 * Source systems: Restaurant365, QuickBooks, Xero
 *
 * MongoDB:  transactions, accounts, journal_entries collections
 * FalkorDB: Transaction, Account nodes
 * FK:       transactionId, accountId — same values in both stores
 */

export type FinanceSource = 'r365' | 'quickbooks' | 'xero' | 'holded';

// ── Account ───────────────────────────────────────────────────────────────────

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface CanonicalAccount {
  // ── Identity ─────────────────────────────────────────────────────────────
  accountId: string;          // PK — provider account ID
  source: FinanceSource;

  // ── Chart of Accounts ────────────────────────────────────────────────────
  name: string;
  code: string | null;        // account number e.g. '4000'
  type: AccountType;
  subtype: string | null;     // e.g. 'Cost of Goods Sold', 'Bank'
  parentId: string | null;    // FK → Account.accountId (for sub-accounts)
  description: string | null;

  // ── Balances ─────────────────────────────────────────────────────────────
  currentBalance: number;
  currency: string;           // ISO 4217 e.g. 'USD'
  isActive: boolean;
  syncedAt: Date;
}

// ── Transaction ───────────────────────────────────────────────────────────────

export type TransactionType =
  | 'invoice'
  | 'payment'
  | 'journal_entry'
  | 'credit_memo'
  | 'bill'
  | 'bill_payment'
  | 'expense'
  | 'deposit'
  | 'transfer';

export interface CanonicalTransaction {
  // ── Identity ─────────────────────────────────────────────────────────────
  transactionId: string;      // PK — provider transaction ID
  source: FinanceSource;

  // ── Classification ───────────────────────────────────────────────────────
  type: TransactionType;
  date: Date;
  postingDate: Date | null;   // accounting date (may differ from transaction date)
  period: string | null;      // e.g. 'Apr 2026'

  // ── Amounts ──────────────────────────────────────────────────────────────
  amount: number;             // absolute value
  debit: number;
  credit: number;
  currency: string;

  // ── Accounts ─────────────────────────────────────────────────────────────
  accountId: string;          // FK → Account.accountId (primary account)
  accountName: string;        // denormalised for readability
  accountCode: string | null;
  offsetAccountId: string | null;  // for double-entry: the other side

  // ── Reference ────────────────────────────────────────────────────────────
  reference: string | null;   // invoice number, check number, etc.
  description: string | null;
  memo: string | null;

  // ── Counterparty ─────────────────────────────────────────────────────────
  partyId: string | null;     // vendor or customer ID
  partyName: string | null;
  partyType: 'vendor' | 'customer' | null;
}

// ── Journal Entry ─────────────────────────────────────────────────────────────
// Multi-line journal entries: one header + N lines

export interface CanonicalJournalEntry {
  // ── Identity ─────────────────────────────────────────────────────────────
  entryId: string;            // PK
  source: FinanceSource;

  // ── Header ───────────────────────────────────────────────────────────────
  date: Date;
  reference: string | null;
  description: string | null;
  status: 'draft' | 'posted' | 'void';
  currency: string;
  totalDebit: number;         // must equal totalCredit (balanced)
  totalCredit: number;

  // ── Lines ─────────────────────────────────────────────────────────────────
  lines: JournalLine[];
}

export interface JournalLine {
  lineId: string;             // PK — entryId + ':' + sequence
  entryId: string;            // FK → JournalEntry.entryId
  accountId: string;          // FK → Account.accountId
  accountName: string;
  accountCode: string | null;
  debit: number;
  credit: number;
  description: string | null;
  partyId: string | null;
  partyName: string | null;
}

/**
 * Thin FalkorDB Transaction node
 */
export type TransactionGraphNode = Pick<
  CanonicalTransaction,
  | 'transactionId'
  | 'source'
  | 'type'
  | 'date'
  | 'amount'
  | 'debit'
  | 'credit'
  | 'accountId'
  | 'accountName'
  | 'accountCode'
  | 'partyName'
  | 'partyType'
>;
