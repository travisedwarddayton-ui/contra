/**
 * OAuth 2.1 + PKCE bridge for MCP-server-backed integrations.
 *
 * MCP servers (mcp.stripe.com, mcp.linear.app, …) expose OAuth via the
 * MCP-mandated discovery endpoints:
 *   /.well-known/oauth-authorization-server         (RFC 8414)
 *   /.well-known/oauth-protected-resource           (MCP spec)
 * and support OAuth 2.0 Dynamic Client Registration (RFC 7591) so SaaS
 * platforms like Contra can register their redirect_uri without a manual
 * back-and-forth with the provider.
 *
 * Why we don't use mcporter's OAuth flow directly: mcporter assumes
 * browser-on-same-machine (opens local browser, listens on localhost).
 * Contra is multi-tenant SaaS — the user's browser can't reach the server's
 * localhost. We drive the OAuth dance ourselves, then plant the resulting
 * access token in the tenant's mcporter.json so subsequent mcporter calls
 * see a cached token.
 *
 * Per-tenant isolation: every operation here reads/writes the tenant's
 * mcporter.json under /var/contra/tenants/<id>/, never a shared store.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  readTenantMcporterConfig,
  writeTenantMcporterConfig,
  upsertTenantMcpServer,
} from './mcp.js';
import type { TenantId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// Discovery — fetch the auth-server metadata for an MCP server URL
// ---------------------------------------------------------------------------

export interface AuthServerMetadata {
  issuer:                   string;
  authorization_endpoint:   string;
  token_endpoint:           string;
  registration_endpoint?:   string;
  scopes_supported?:        string[];
  code_challenge_methods_supported?: string[];
}

/**
 * Resolve the OAuth authorization-server metadata for an MCP server URL.
 *
 * Strategy (matches MCP spec + RFC 8414):
 *   1. GET <mcpUrl>/.well-known/oauth-protected-resource → resource metadata
 *      whose `authorization_servers` field lists the AS URL(s)
 *   2. Per RFC 8414 §3: when the AS URL has a path component, the metadata
 *      URI inserts `.well-known/oauth-authorization-server` BETWEEN host and
 *      path. So for `https://access.stripe.com/mcp`, the discovery doc is at
 *      `https://access.stripe.com/.well-known/oauth-authorization-server/mcp`.
 *      Falls back to OIDC `/.well-known/openid-configuration` if the OAuth
 *      doc 404s — many providers expose OIDC instead of (or alongside) RFC 8414.
 *   3. If both fail and the MCP URL itself is at the path root, try treating
 *      the MCP URL as the issuer.
 */
export async function discoverAuthServer(mcpUrl: string): Promise<AuthServerMetadata> {
  const baseUrl = new URL(mcpUrl);
  const prUrl = new URL('/.well-known/oauth-protected-resource', baseUrl);
  let asBase: URL = baseUrl;

  try {
    const prRes = await fetch(prUrl, { headers: { accept: 'application/json' } });
    if (prRes.ok) {
      const pr = await prRes.json() as { authorization_servers?: string[] };
      if (Array.isArray(pr.authorization_servers) && pr.authorization_servers.length > 0) {
        asBase = new URL(pr.authorization_servers[0]);
      }
    }
  } catch {
    // Fall through to AS-at-MCP-root assumption
  }

  // RFC 8414 §3 well-known URI construction: insert well-known between host and path.
  // E.g. issuer https://example.com/foo/bar  →  https://example.com/.well-known/oauth-authorization-server/foo/bar
  const candidates: string[] = [];
  const asPath = asBase.pathname.replace(/\/$/, '');
  if (asPath && asPath !== '/') {
    candidates.push(`${asBase.origin}/.well-known/oauth-authorization-server${asPath}`);
    candidates.push(`${asBase.origin}/.well-known/openid-configuration${asPath}`);
  }
  // Always try the root-issuer form as a fallback (covers servers that put the
  // discovery doc at the host root regardless of advertised path)
  candidates.push(`${asBase.origin}/.well-known/oauth-authorization-server`);
  candidates.push(`${asBase.origin}/.well-known/openid-configuration`);

  let lastErr = '';
  for (const url of candidates) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (!r.ok) { lastErr = `${url} → ${r.status}`; continue; }
      const md = await r.json() as AuthServerMetadata;
      if (md.authorization_endpoint && md.token_endpoint) {
        return md;
      }
      lastErr = `${url} → returned malformed metadata`;
    } catch (e: any) {
      lastErr = `${url} → ${e?.message ?? e}`;
    }
  }
  throw new Error(`OAuth discovery failed; tried ${candidates.length} endpoint(s). Last: ${lastErr}`);
}

// ---------------------------------------------------------------------------
// Dynamic Client Registration (RFC 7591)
// ---------------------------------------------------------------------------

export interface ClientRegistration {
  client_id:      string;
  client_secret?: string;
  registration_access_token?: string;
  redirect_uris:  string[];
  scope?:         string;
}

/**
 * Register Contra as a client with the AS. Idempotent at the call site —
 * callers cache the resulting registration in the tenant's mcporter.json.
 */
export async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  scope?: string,
): Promise<ClientRegistration> {
  const body: Record<string, unknown> = {
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'none', // PKCE-only public client
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: 'Contra',
  };
  if (scope) body.scope = scope;
  const res = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Dynamic client registration failed: ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json() as Promise<ClientRegistration>;
}

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

export interface PkcePair {
  codeVerifier:  string;
  codeChallenge: string;
}

export function generatePkce(): PkcePair {
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------------------------------------------------------------------------
// Authorize URL construction
// ---------------------------------------------------------------------------

export interface AuthorizeUrlParams {
  authorizationEndpoint: string;
  clientId:              string;
  redirectUri:           string;
  scope?:                string;
  state:                 string;
  codeChallenge:         string;
}

export function buildAuthorizeUrl(p: AuthorizeUrlParams): string {
  const u = new URL(p.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', p.clientId);
  u.searchParams.set('redirect_uri', p.redirectUri);
  if (p.scope) u.searchParams.set('scope', p.scope);
  u.searchParams.set('state', p.state);
  u.searchParams.set('code_challenge', p.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

// ---------------------------------------------------------------------------
// Code exchange
// ---------------------------------------------------------------------------

export interface OAuthTokenResponse {
  access_token:   string;
  token_type:     string;
  expires_in?:    number;
  refresh_token?: string;
  scope?:         string;
}

export async function exchangeCode(p: {
  tokenEndpoint: string;
  clientId:      string;
  clientSecret?: string;
  code:          string;
  redirectUri:   string;
  codeVerifier:  string;
}): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    grant_type:    'authorization_code',
    code:          p.code,
    redirect_uri:  p.redirectUri,
    client_id:     p.clientId,
    code_verifier: p.codeVerifier,
  });
  if (p.clientSecret) body.set('client_secret', p.clientSecret);

  const res = await fetch(p.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Token exchange failed: ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json() as Promise<OAuthTokenResponse>;
}

// ---------------------------------------------------------------------------
// Persist token into mcporter.json — the format mcporter expects on its
// next `runtime.callTool()` call. The exact key shape is mcporter-internal;
// we use a documented subset (`oauth.access_token`) that mcporter checks
// before initiating a new flow.
// ---------------------------------------------------------------------------

export interface PersistTokenParams {
  tenantId:    TenantId;
  serverName:  string;            // e.g. 'stripe'
  serverUrl:   string;
  token:       OAuthTokenResponse;
  clientId:    string;
}

export async function persistOAuthToken(p: PersistTokenParams): Promise<void> {
  await upsertTenantMcpServer(p.tenantId, p.serverName, {
    url: p.serverUrl,
    transport: 'http',
    oauth: {
      access_token:   p.token.access_token,
      token_type:     p.token.token_type,
      expires_in:     p.token.expires_in,
      refresh_token:  p.token.refresh_token,
      scope:          p.token.scope,
      client_id:      p.clientId,
      acquired_at:    new Date().toISOString(),
    },
  });
}

// ---------------------------------------------------------------------------
// In-flight session state — codeVerifier + clientId need to survive the
// browser round-trip. Lives in express-session; not the mcporter.json.
// ---------------------------------------------------------------------------

export interface PendingOAuthSession {
  tenantId:        string;
  integrationId:   string;
  serverName:      string;
  serverUrl:       string;
  clientId:        string;
  clientSecret?:   string;
  codeVerifier:    string;
  state:           string;
  tokenEndpoint:   string;
  redirectUri:     string;
  expiresAt:       number;
}

const PENDING_OAUTH_TTL_MS = 10 * 60_000;

export function newPendingState(): string {
  return base64Url(randomBytes(16));
}

export function newPendingExpiry(): number {
  return Date.now() + PENDING_OAUTH_TTL_MS;
}

// ---------------------------------------------------------------------------
// Convenience: full discovery + registration cycle, cached in mcporter.json
// so we don't re-register the client on every connect.
// ---------------------------------------------------------------------------

export interface PreparedAuth {
  authorizationEndpoint: string;
  tokenEndpoint:         string;
  clientId:              string;
  clientSecret?:         string;
  scope?:                string;
}

/**
 * Idempotent: discover + register-if-needed. Caches the client registration
 * in the tenant's mcporter.json under `mcpServers.<server>.oauth_client` so
 * we re-use the same client_id on subsequent connect attempts.
 */
export async function prepareAuthForServer(p: {
  tenantId:    TenantId;
  serverName:  string;
  serverUrl:   string;
  redirectUri: string;
  scope?:      string;
}): Promise<PreparedAuth> {
  const md = await discoverAuthServer(p.serverUrl);

  const cfg = await readTenantMcporterConfig(p.tenantId);
  const existing = cfg.mcpServers[p.serverName] as Record<string, any> | undefined;
  const cachedClient = existing?.oauth_client as ClientRegistration | undefined;

  let client: ClientRegistration;
  if (cachedClient?.client_id) {
    client = cachedClient;
  } else if (md.registration_endpoint) {
    // DCR: do NOT auto-stuff every supported scope at registration. Many
    // providers (Stripe in particular) reject scopes there even though they
    // appear in scopes_supported. Register without scope; assert scopes only
    // at authorize time, where the user sees them and can grant explicitly.
    client = await registerClient(md.registration_endpoint, p.redirectUri, undefined);
    // Cache for future connects — preserve any existing fields on the server entry
    cfg.mcpServers[p.serverName] = {
      ...(existing ?? {}),
      url: p.serverUrl,
      transport: 'http',
      oauth_client: client,
    };
    await writeTenantMcporterConfig(p.tenantId, cfg);
  } else {
    throw new Error(
      `MCP server ${p.serverUrl} requires OAuth but its AS does not advertise a registration_endpoint. ` +
      `Pre-register a client and add OAUTH_CLIENT_ID to the integration registry.`,
    );
  }

  return {
    authorizationEndpoint: md.authorization_endpoint,
    tokenEndpoint:         md.token_endpoint,
    clientId:              client.client_id,
    clientSecret:          client.client_secret,
    // Only honour caller-provided scope; do NOT default to scopes_supported.
    scope:                 p.scope,
  };
}
