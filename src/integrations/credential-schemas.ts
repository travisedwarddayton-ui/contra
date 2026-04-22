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

// ---------------------------------------------------------------------------
// Holded — Spanish accounting
// Docs: https://developers.holded.com/reference (invoicing API key header 'key')
// ---------------------------------------------------------------------------

const holdedSchema: CredentialSchema = {
  fields: [
    {
      key: 'apiKey',
      label: 'Holded API Key',
      type: 'password',
      required: true,
      helpText: 'Holded → Control Panel → Developers → Create API Key with read scopes.',
      placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    },
  ],
  validate: async (creds) => {
    const err = missing(creds, ['apiKey']);
    if (err) return { ok: false, error: err };
    try {
      const res = await safeFetch(
        'https://api.holded.com/api/invoicing/v1/contacts?limit=1',
        { headers: { accept: 'application/json', key: creds.apiKey } },
      );
      if (res.status === 401 || res.status === 403) return { ok: false, error: 'Holded rejected the API key (unauthorized).' };
      if (!res.ok) return { ok: false, error: `Holded returned ${res.status}` };
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: `Could not reach Holded: ${e?.message || e}` };
    }
  },
};

// ---------------------------------------------------------------------------
// Stripe — payments
// Docs: https://stripe.com/docs/keys — use a RESTRICTED key with read scopes
// ---------------------------------------------------------------------------

const stripeSchema: CredentialSchema = {
  fields: [
    {
      key: 'apiKey',
      label: 'Stripe Restricted API Key',
      type: 'password',
      required: true,
      helpText: 'Stripe → Developers → API keys → Create restricted key. Grant READ on: Charges, Customers, Invoices, Subscriptions, Payouts.',
      placeholder: 'rk_live_...',
    },
  ],
  validate: async (creds) => {
    const err = missing(creds, ['apiKey']);
    if (err) return { ok: false, error: err };
    if (!/^r?k_(live|test)_/.test(creds.apiKey)) {
      return { ok: false, error: 'Key does not look like a Stripe key (expected rk_live_…, sk_live_…, rk_test_…, or sk_test_…).' };
    }
    try {
      const res = await safeFetch(
        'https://api.stripe.com/v1/charges?limit=1',
        { headers: { Authorization: `Bearer ${creds.apiKey}` } },
      );
      if (res.status === 401) return { ok: false, error: 'Stripe rejected the key (unauthorized).' };
      if (res.status === 403) return { ok: false, error: 'Key lacks read scope on charges. Grant READ on Charges.' };
      if (!res.ok) return { ok: false, error: `Stripe returned ${res.status}` };
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: `Could not reach Stripe: ${e?.message || e}` };
    }
  },
};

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
// Toast POS — existing pattern
// ---------------------------------------------------------------------------

const toastSchema: CredentialSchema = {
  fields: [
    { key: 'clientId',       label: 'Client ID',       type: 'text',     required: true  },
    { key: 'clientSecret',   label: 'Client Secret',   type: 'password', required: true  },
    { key: 'restaurantGuid', label: 'Restaurant GUID', type: 'text',     required: true  },
  ],
  validate: async (creds) => {
    const err = missing(creds, ['clientId', 'clientSecret', 'restaurantGuid']);
    if (err) return { ok: false, error: err };
    try {
      const res = await safeFetch(
        'https://ws-api.toasttab.com/authentication/v1/authentication/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId:     creds.clientId,
            clientSecret: creds.clientSecret,
            userAccessType: 'TOAST_MACHINE_CLIENT',
          }),
        },
      );
      if (res.status === 401 || res.status === 403) return { ok: false, error: 'Toast rejected credentials (unauthorized).' };
      if (!res.ok) return { ok: false, error: `Toast returned ${res.status}` };
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: `Could not reach Toast: ${e?.message || e}` };
    }
  },
};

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
  holded:  holdedSchema,
  stripe:  stripeSchema,
  thefork: theForkSchema,
  toast:   toastSchema,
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
