/**
 * Live email fetch — proxies directly to Gmail / Microsoft Graph so the
 * agent can read the inbox the moment an account is connected, without
 * waiting for the background import to land data in Mongo/FalkorDB.
 *
 * Semantics: returns normalized email summaries in the same shape as the
 * indexed tools (get_recent_emails) so the agent can treat results uniformly.
 *
 * Limitations:
 *   - No semantic search (would require embeddings — by design, deferred to
 *     the indexed tools once sync catches up).
 *   - No cross-SOR joins. Cross-inbox aggregation only.
 *   - Each call makes real HTTP requests to the provider, so rate limits
 *     and latency apply. Default limit is kept small (15).
 */

import { getValidAccessToken } from '../core/oauth-refresh.js';
import { listAccountsByTenant } from '../core/email-accounts.js';
import type { EmailAccount } from '../core/types.js';

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me';

export interface LiveInboxParams {
  query?:       string;       // pass-through to the provider's search
  limit?:       number;       // per-account cap; default 15, max 25
  unread_only?: boolean;
  since_days?:  number;       // e.g. 7 = last week. Omit for all time.
}

export interface LiveEmailMessage {
  messageId:      string;
  source:         'gmail' | 'outlook';
  accountId:      string;
  accountAddress: string;
  subject:        string;
  fromAddress:    string | null;
  fromName:       string | null;
  snippet:        string;
  receivedAt:     string;     // ISO
  isRead:         boolean;
}

export interface LiveInboxResult {
  count:    number;
  messages: LiveEmailMessage[];
  /** Per-account failures (e.g. needsReauth) so the agent can surface them. */
  warnings: Array<{ accountId: string; address: string; error: string }>;
}

// ---------------------------------------------------------------------------
// Public entry — aggregate across all connected inboxes for a tenant
// ---------------------------------------------------------------------------

export async function liveInbox(
  tenantId: string,
  params: LiveInboxParams,
): Promise<LiveInboxResult> {
  const perAccountLimit = Math.min(Math.max(params.limit ?? 15, 1), 25);

  const accounts = (await listAccountsByTenant(tenantId)).filter(a => a.isConnected);
  if (accounts.length === 0) {
    return { count: 0, messages: [], warnings: [] };
  }

  const results = await Promise.all(
    accounts.map(a => fetchForAccount(tenantId, a, { ...params, limit: perAccountLimit })),
  );

  const messages: LiveEmailMessage[] = [];
  const warnings: LiveInboxResult['warnings'] = [];
  for (const r of results) {
    messages.push(...r.messages);
    if (r.error) warnings.push({ accountId: r.account.accountId, address: r.account.address, error: r.error });
  }

  // Unified order: newest first. Trim to the requested overall limit
  // (the agent doesn't care that we hit per-account individually).
  messages.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const trimmed = messages.slice(0, perAccountLimit);

  return { count: trimmed.length, messages: trimmed, warnings };
}

// ---------------------------------------------------------------------------
// Per-account dispatch
// ---------------------------------------------------------------------------

interface AccountFetch {
  account:  EmailAccount;
  messages: LiveEmailMessage[];
  error?:   string;
}

async function fetchForAccount(
  tenantId: string,
  account: EmailAccount,
  params: LiveInboxParams,
): Promise<AccountFetch> {
  try {
    if (account.provider === 'gmail') {
      const messages = await fetchGmailLive(tenantId, account, params);
      return { account, messages };
    }
    if (account.provider === 'outlook') {
      const messages = await fetchOutlookLive(tenantId, account, params);
      return { account, messages };
    }
    return { account, messages: [], error: `Unsupported provider: ${account.provider}` };
  } catch (err: any) {
    return { account, messages: [], error: err.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Gmail
// ---------------------------------------------------------------------------

async function fetchGmailLive(
  tenantId: string,
  account: EmailAccount,
  params: LiveInboxParams,
): Promise<LiveEmailMessage[]> {
  const accessToken = await getValidAccessToken(tenantId, account.accountId);

  // Build Gmail search query
  const parts: string[] = [];
  if (params.query)       parts.push(params.query);
  if (params.unread_only) parts.push('is:unread');
  if (params.since_days)  parts.push(`newer_than:${params.since_days}d`);
  // Default to inbox unless the user's query explicitly targets something else
  if (!params.query || !/\b(in:|label:)/i.test(params.query)) parts.push('in:inbox');

  const qs = new URLSearchParams({
    maxResults: String(params.limit ?? 15),
    q:          parts.join(' '),
  });

  const listRes = await gmailFetch(`${GMAIL_BASE}/messages?${qs}`, accessToken);
  const ids: string[] = (listRes.messages ?? []).map((m: any) => m.id);
  if (ids.length === 0) return [];

  // Metadata-only fetch — fast, no body parsing
  const headers = ['From', 'Subject', 'Date'].map(h => `metadataHeaders=${h}`).join('&');
  const details = await Promise.all(
    ids.map(id => gmailFetch(
      `${GMAIL_BASE}/messages/${id}?format=metadata&${headers}`,
      accessToken,
    )),
  );

  return details.map(raw => normalizeGmail(raw, account));
}

async function gmailFetch(url: string, accessToken: string): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Gmail ${res.status} on ${url.replace(GMAIL_BASE, '')}`);
  return res.json();
}

function normalizeGmail(raw: any, account: EmailAccount): LiveEmailMessage {
  const headers: Array<{ name: string; value: string }> = raw.payload?.headers ?? [];
  const get = (name: string) =>
    headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
  const fromRaw = get('From');
  const { name: fromName, address: fromAddress } = parseFromHeader(fromRaw);
  const subject  = get('Subject') || '(no subject)';
  const dateRaw  = get('Date');
  const receivedAt = raw.internalDate
    ? new Date(parseInt(raw.internalDate, 10)).toISOString()
    : (dateRaw ? new Date(dateRaw).toISOString() : new Date().toISOString());
  const labels: string[] = raw.labelIds ?? [];

  return {
    messageId:      raw.id,
    source:         'gmail',
    accountId:      account.accountId,
    accountAddress: account.address,
    subject,
    fromAddress,
    fromName,
    snippet:        (raw.snippet ?? '').slice(0, 200),
    receivedAt,
    isRead:         !labels.includes('UNREAD'),
  };
}

// ---------------------------------------------------------------------------
// Outlook / Microsoft Graph
// ---------------------------------------------------------------------------

async function fetchOutlookLive(
  tenantId: string,
  account: EmailAccount,
  params: LiveInboxParams,
): Promise<LiveEmailMessage[]> {
  const accessToken = await getValidAccessToken(tenantId, account.accountId);

  const qs = new URLSearchParams({
    $top:     String(params.limit ?? 15),
    $select:  'id,subject,from,receivedDateTime,bodyPreview,isRead',
    $orderby: 'receivedDateTime desc',
  });

  // Graph's $search is incompatible with $orderby and $filter on some fields.
  // So: if there's a query, use $search (drops $orderby — trust relevance);
  // otherwise use $filter to apply unread/since predicates.
  const extraHeaders: Record<string, string> = {};
  if (params.query) {
    qs.delete('$orderby');
    qs.set('$search', `"${params.query.replace(/"/g, '\\"')}"`);
    extraHeaders['ConsistencyLevel'] = 'eventual';
  } else {
    const filters: string[] = [];
    if (params.unread_only) filters.push('isRead eq false');
    if (params.since_days) {
      const since = new Date(Date.now() - params.since_days * 86400_000).toISOString();
      filters.push(`receivedDateTime ge ${since}`);
    }
    if (filters.length > 0) qs.set('$filter', filters.join(' and '));
  }

  const url = `${GRAPH_BASE}/mailFolders/inbox/messages?${qs}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...extraHeaders,
    },
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Graph ${res.status}: ${txt.slice(0, 200)}`);
  }
  const body = await res.json();

  return (body.value ?? []).map((raw: any) => normalizeOutlook(raw, account));
}

function normalizeOutlook(raw: any, account: EmailAccount): LiveEmailMessage {
  const from = raw.from?.emailAddress;
  return {
    messageId:      raw.id,
    source:         'outlook',
    accountId:      account.accountId,
    accountAddress: account.address,
    subject:        raw.subject || '(no subject)',
    fromAddress:    (from?.address ?? '').toLowerCase() || null,
    fromName:       from?.name?.trim() || null,
    snippet:        (raw.bodyPreview ?? '').slice(0, 200),
    receivedAt:     raw.receivedDateTime || new Date().toISOString(),
    isRead:         !!raw.isRead,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseFromHeader(raw: string): { name: string | null; address: string | null } {
  if (!raw) return { name: null, address: null };
  const m = raw.match(/^(.*?)\s*<([^>]+)>/);
  if (m) return { name: (m[1] || '').trim() || null, address: m[2].trim().toLowerCase() };
  return { name: null, address: raw.trim().toLowerCase() };
}
