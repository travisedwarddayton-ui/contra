/**
 * Credential schemas — per-integration whitelist of expected fields and
 * live-API validators. Used by `POST /api/integrations/:id/credentials`
 * to (a) reject unknown/missing fields, (b) verify the credentials
 * actually work against the provider before persisting.
 *
 * Shape of each entry:
 *   fields:   array of { key, label, type, required, helpText? }
 *   validate: async (creds) => { ok, error? }
 */

export interface CredentialField {
  key:        string;
  label:      string;
  type:       'text' | 'password' | 'url';
  required:   boolean;
  helpText?:  string;
  placeholder?: string;
}

export interface CredentialValidationResult {
  ok:     boolean;
  error?: string;
}

export interface CredentialSchema {
  fields:   CredentialField[];
  validate: (creds: Record<string, string>) => Promise<CredentialValidationResult>;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function missing(creds: Record<string, string>, required: string[]): string | null {
  const missing = required.filter(k => !creds[k] || !creds[k].trim());
  if (missing.length > 0) return `Missing required field(s): ${missing.join(', ')}`;
  return null;
}

async function safeFetch(url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// Holded credential schema removed in Phase 2 of ADR 0001 rev-4 —
// holded-agent (src/agents/holded/graph.ts) now owns the connect flow.

// Stripe credential schema removed in Phase 1 of ADR 0001 rev-4 —
// stripe-agent (src/agents/stripe/graph.ts) now owns the connect flow via
// mcp.stripe.com + mcporter. See POST /api/integrations/stripe/connect.

// ---------------------------------------------------------------------------
// TheFork — reservations (Partner API)
// Docs: https://partners.thefork.com/ — apiKey + restaurantId required
// ---------------------------------------------------------------------------

const theForkSchema: CredentialSchema = {
  fields: [
    {
      key: 'apiKey',
      label: 'TheFork Partner API Key',
      type: 'password',
      required: true,
      helpText: 'Provisioned by your TheFork account manager.',
    },
    {
      key: 'restaurantId',
      label: 'TheFork Restaurant ID',
      type: 'text',
      required: true,
      helpText: 'Your numeric restaurant identifier from TheFork Manager.',
    },
  ],
  validate: async (creds) => {
    const err = missing(creds, ['apiKey', 'restaurantId']);
    if (err) return { ok: false, error: err };
    // TheFork's Partner API endpoints are gated by agreement — we do a soft
    // validation: check the ID is numeric and the key is non-trivial. A real
    // probe call requires the partner-specific base URL, which is assigned
    // per-partner. Actual live validation happens on first sync.
    if (!/^\d+$/.test(creds.restaurantId)) {
      return { ok: false, error: 'Restaurant ID must be numeric.' };
    }
    if (creds.apiKey.length < 16) {
      return { ok: false, error: 'API key looks too short.' };
    }
    return { ok: true };
  },
};

// ---------------------------------------------------------------------------
// Toast POS — schema retired in Phase 3c.
// toast-agent now collects clientId/clientSecret/restaurantGuid via the
// apikey-required form on POST /api/integrations/toast/connect (server.ts)
// and validates by spawning mcp-toast and listing tools. No schema entry.
// ---------------------------------------------------------------------------
// Restaurant365 — existing pattern
// ---------------------------------------------------------------------------

const r365Schema: CredentialSchema = {
  fields: [
    { key: 'username',  label: 'Username',  type: 'text',     required: true },
    { key: 'password',  label: 'Password',  type: 'password', required: true },
    { key: 'subdomain', label: 'Subdomain', type: 'text',     required: true, helpText: 'e.g. if you log in at acme.restaurant365.net, the subdomain is "acme".' },
  ],
  validate: async (creds) => {
    const err = missing(creds, ['username', 'password', 'subdomain']);
    if (err) return { ok: false, error: err };
    if (!/^[a-z0-9-]+$/i.test(creds.subdomain)) {
      return { ok: false, error: 'Subdomain contains invalid characters.' };
    }
    try {
      const res = await safeFetch(
        `https://${creds.subdomain}.restaurant365.net/api/login`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: creds.username, password: creds.password }),
        },
      );
      if (res.status === 401 || res.status === 403) return { ok: false, error: 'R365 rejected credentials.' };
      if (!res.ok) return { ok: false, error: `R365 returned ${res.status}` };
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: `Could not reach R365: ${e?.message || e}` };
    }
  },
};

// ---------------------------------------------------------------------------
// Generic api-key fallback — for integrations we haven't written a schema for
// ---------------------------------------------------------------------------

const genericApiKeySchema: CredentialSchema = {
  fields: [
    { key: 'apiKey', label: 'API Key', type: 'password', required: true },
  ],
  validate: async (creds) => {
    const err = missing(creds, ['apiKey']);
    return err ? { ok: false, error: err } : { ok: true };
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const SCHEMAS: Record<string, CredentialSchema> = {
  // holded: removed — see Phase 2 note above
  // stripe: removed — see Phase 1 note above
  thefork: theForkSchema,
  // toast: removed — see Phase 3c note above
  r365:    r365Schema,
};

export function getCredentialSchema(integrationId: string): CredentialSchema | null {
  return SCHEMAS[integrationId] ?? null;
}

/** Fallback (used for any integration marked apikey without a custom schema). */
export function getGenericApiKeySchema(): CredentialSchema {
  return genericApiKeySchema;
}

/** Return only the field descriptors (used by the UI) — never the validator. */
export function getCredentialFields(integrationId: string): CredentialField[] {
  return (SCHEMAS[integrationId] ?? genericApiKeySchema).fields;
}
