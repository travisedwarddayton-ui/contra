/**
 * Composio IO boundary for Gmail — the ONLY place that talks to Composio.
 *
 * Managed-OAuth Gmail: one account-level Composio API key + a Composio-managed
 * auth config. Each Contra tenant is a Composio `user_id` (= tenantId). No
 * per-user Composio account; no Google app verification on us.
 *
 * Pure IO — no business logic, no persistence. The ingestion graph orchestrates;
 * this module only fetches. Secrets come from env, never logged.
 *
 * Env: COMPOSIO_API_KEY, COMPOSIO_GMAIL_AUTH_CONFIG
 */

const BASE = 'https://backend.composio.dev/api/v3';
const KEY = () => process.env.COMPOSIO_API_KEY ?? '';
const AUTH_CONFIG = () => process.env.COMPOSIO_GMAIL_AUTH_CONFIG ?? '';

export const GMAIL_CONFIGURED = () => Boolean(KEY() && AUTH_CONFIG());

async function call<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'x-api-key': KEY(), 'Content-Type': 'application/json' },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: any; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`composio ${path} ${res.status}: ${text.slice(0, 300)}`);
  return json as T;
}

/** One-click "Sign in with Google" link for this user. `callbackUrl` (if given)
 *  is where Composio sends the browser back after authorization. */
export async function connectLink(userId: string, callbackUrl?: string): Promise<string> {
  const body: Record<string, unknown> = { auth_config_id: AUTH_CONFIG(), user_id: userId };
  if (callbackUrl) body.callback_url = callbackUrl;
  const d = await call('/connected_accounts/link', { method: 'POST', body });
  const url = d.redirect_url ?? d.redirectUrl;
  if (!url) throw new Error('composio: no redirect_url returned');
  return url;
}

/** The connected Gmail address for this user (via GMAIL_GET_PROFILE). */
export async function getProfileEmail(userId: string): Promise<string> {
  const d = await call('/tools/execute/GMAIL_GET_PROFILE', {
    method: 'POST',
    body: { user_id: userId, arguments: {} },
  });
  const data = d?.data ?? {};
  return String(data.emailAddress ?? data.response_data?.emailAddress ?? data.email ?? '').toLowerCase();
}

export interface GmailConnection { connected: boolean; status: string; id?: string }

/** Is this user's Gmail connected (ACTIVE)? */
export async function connectionStatus(userId: string): Promise<GmailConnection> {
  const d = await call(`/connected_accounts?user_ids=${encodeURIComponent(userId)}&toolkit_slugs=gmail`);
  const items = d.items ?? (Array.isArray(d) ? d : []);
  const active = items.find((c: any) => c.status === 'ACTIVE') ?? items[0];
  return { connected: active?.status === 'ACTIVE', status: active?.status ?? 'NOT_CONNECTED', id: active?.id };
}

export interface RawGmailMessage { [k: string]: any }

/** Fetch a page of raw Gmail messages for this user (full text). Paginated. */
export async function fetchRawMessages(
  userId: string,
  opts: { maxResults?: number; pageToken?: string; query?: string } = {},
): Promise<{ messages: RawGmailMessage[]; nextPageToken: string | null }> {
  const args: Record<string, unknown> = { max_results: opts.maxResults ?? 25 };
  if (opts.pageToken) args.page_token = opts.pageToken;
  if (opts.query) args.query = opts.query;
  const d = await call('/tools/execute/GMAIL_FETCH_EMAILS', {
    method: 'POST',
    body: { user_id: userId, arguments: args },
  });
  const data = d?.data ?? {};
  return {
    messages: data.messages ?? data.response_data?.messages ?? [],
    nextPageToken: data.nextPageToken ?? data.next_page_token ?? null,
  };
}

/** Reply to a Gmail thread via Composio (no Contra OAuth token needed). */
export async function replyToThread(
  userId: string,
  args: { thread_id: string; recipient_email: string; message_body: string },
): Promise<{ id: string; threadId: string }> {
  const d = await call('/tools/execute/GMAIL_REPLY_TO_THREAD', {
    method: 'POST',
    body: { user_id: userId, arguments: args },
  });
  const data = d?.data ?? {};
  return {
    id: String(data.id ?? data.messageId ?? data.response_data?.id ?? 'sent'),
    threadId: String(data.threadId ?? data.thread_id ?? args.thread_id),
  };
}
