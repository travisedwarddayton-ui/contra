import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import path from 'path';
import { fileURLToPath } from 'url';

import { ensureIndexes, getSystemMongoUri } from './core/db/mongo.js';
import {
  getGoogleAuthUrl,
  handleGoogleCallback,
  getGoogleAddInboxAuthUrl,
  getGoogleReconnectAuthUrl,
  getGoogleServiceAuthUrl,
  isGoogleServiceIntegration,
  getMicrosoftAuthUrl,
  handleMicrosoftCallback,
  AddressConflictError,
} from './core/auth.js';
import { getCredentialSchema, getGenericApiKeySchema, getCredentialFields } from './integrations/credential-schemas.js';
import { saveCredentials, deleteCredentials } from './core/integration-credentials.js';
import { INTEGRATION_CATALOG } from './integrations/registry.js';
import {
  listAccountsByTenant,
  getAccountById,
  disconnectAccount,
  emailCountsByAccount,
} from './core/email-accounts.js';
import { requireAuth, requireAuthApi } from './core/middleware.js';
import { getTenant, setOnboardingStatus, updateOrgProfile } from './core/tenant.js';
import {
  getMarketplaceView,
  markConnected,
  markDisconnected,
} from './integrations/registry.js';
import { getOnboardingState, saveOrgSetup, markComplete } from './onboarding/store.js';
import { getAgentList, getAgentConfig } from './agents/registry.js';
import { runAgentStream } from './agents/loop.js';
import { getToolsForIntegrations } from './agents/tools.js';
import { provisionAgents } from './agents/provisioner.js';
import { syncIntegrationBackground } from './integrations/sync.js';

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BUILD_HASH = Date.now().toString(36);
const PORT = process.env.PORT || 3200;

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

const sessionStore = MongoStore.create({
  mongoUrl: getSystemMongoUri(),
  collectionName: 'sessions',
  ttl: 60 * 60 * 24 * 7, // 7 days
  mongoOptions: {},
});

sessionStore.on('error', (err: Error) => {
  console.error('[session-store] Non-fatal error:', err.message);
});

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
    },
  }),
);

// ---------------------------------------------------------------------------
// Page routes (before static — need auth guards)
// ---------------------------------------------------------------------------

app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/dashboard.html', requireAuth, (_req, res) => {
  // Serve dashboard with cache-busting headers
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html'));
});

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

app.use(
  express.static(PUBLIC_DIR, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('app.js') || filePath.endsWith('style.css')) {
        res.setHeader('Cache-Control', 'no-store');
      }
    },
  }),
);

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------

// Google
app.get('/auth/google', (_req, res) => {
  try {
    const url = getGoogleAuthUrl();
    res.redirect(url);
  } catch (err: any) {
    console.error('[auth/google]', err.message);
    res.status(500).send('OAuth configuration error');
  }
});

app.get('/auth/google/callback', async (req, res) => {
  const { code, state, error } = req.query as Record<string, string>;

  if (error || !code) {
    console.warn('[auth/google/callback] OAuth error:', error);
    return res.redirect('/?error=oauth_denied');
  }

  try {
    const result = await handleGoogleCallback(code, state, req.session);

    if (result.mode === 'signin') {
      req.session.user = result.session;
      return res.redirect('/dashboard.html');
    }

    // add-inbox / reconnect — user is already signed in, return to the
    // dashboard with a toast hint so the UI can refresh the integrations view.
    const addr = encodeURIComponent(result.address);
    return res.redirect(`/dashboard.html?accounts=${result.mode}&address=${addr}`);
  } catch (err: any) {
    console.error('[auth/google/callback]', err.message);
    if (err instanceof AddressConflictError) {
      const addr = encodeURIComponent(err.address);
      return res.redirect(`/dashboard.html?accounts=conflict&address=${addr}`);
    }
    res.redirect('/?error=oauth_failed');
  }
});

// Microsoft
app.get('/auth/microsoft', (_req, res) => {
  try {
    const url = getMicrosoftAuthUrl();
    res.redirect(url);
  } catch (err: any) {
    console.error('[auth/microsoft]', err.message);
    res.status(500).send('OAuth configuration error');
  }
});

app.get('/auth/microsoft/callback', async (req, res) => {
  const { code, error } = req.query as Record<string, string>;

  if (error || !code) {
    console.warn('[auth/microsoft/callback] OAuth error:', error);
    return res.redirect('/?error=oauth_denied');
  }

  try {
    const user = await handleMicrosoftCallback(code);
    req.session.user = user;
    res.redirect('/dashboard.html');
  } catch (err: any) {
    console.error('[auth/microsoft/callback]', err.message);
    res.redirect('/?error=oauth_failed');
  }
});

// Logout
app.get('/auth/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) console.error('[auth/logout] Session destroy error:', err.message);
    res.redirect('/');
  });
});

// ---------------------------------------------------------------------------
// Onboarding API
// ---------------------------------------------------------------------------

app.post('/api/onboarding/org', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { orgName, industry } = req.body as { orgName?: string; industry?: string };

  if (!orgName || !industry) {
    return res.status(400).json({ error: 'orgName and industry are required' });
  }

  try {
    await saveOrgSetup(tenantId, orgName, industry);
    await updateOrgProfile(tenantId, orgName, industry);
    await setOnboardingStatus(tenantId, 'integrating');
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[api/onboarding/org]', err.message);
    res.status(500).json({ error: 'Failed to save org setup' });
  }
});

app.get('/api/onboarding/integrations', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const view = await getMarketplaceView(tenantId);
    res.json(view);
  } catch (err: any) {
    console.error('[api/onboarding/integrations]', err.message);
    res.status(500).json({ error: 'Failed to fetch integrations' });
  }
});

app.get('/api/onboarding/status', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const state = await getOnboardingState(tenantId);
    res.json(state ?? { tenantId, currentStep: 'org_setup', orgName: '', industry: '', connectedCount: 0, completedAt: null });
  } catch (err: any) {
    console.error('[api/onboarding/status]', err.message);
    res.status(500).json({ error: 'Failed to fetch onboarding status' });
  }
});

app.post('/api/onboarding/complete', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    await markComplete(tenantId);
    await setOnboardingStatus(tenantId, 'active');
    const tenant = await getTenant(tenantId);
    if (tenant) await provisionAgents(tenant);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[api/onboarding/complete]', err.message);
    res.status(500).json({ error: 'Failed to complete onboarding' });
  }
});

// ---------------------------------------------------------------------------
// Integration API
// ---------------------------------------------------------------------------

app.get('/api/integrations', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const view = await getMarketplaceView(tenantId);
    res.json(view);
  } catch (err: any) {
    console.error('[api/integrations]', err.message);
    res.status(500).json({ error: 'Failed to fetch integrations' });
  }
});

app.get('/api/integrations/:id/auth', requireAuthApi, async (req, res) => {
  const { id } = req.params;

  try {
    const meta = INTEGRATION_CATALOG.find(i => i.id === id);
    if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });

    if (meta.authType !== 'oauth2') {
      return res.status(400).json({ error: `Integration ${id} does not use OAuth` });
    }

    let authUrl: string;
    if (id === 'gmail') {
      authUrl = getGoogleAuthUrl();
    } else if (id === 'outlook') {
      authUrl = getMicrosoftAuthUrl();
    } else if (isGoogleServiceIntegration(id)) {
      authUrl = getGoogleServiceAuthUrl(req.session, id);
    } else {
      return res.status(501).json({ error: `OAuth flow not yet implemented for: ${id}` });
    }

    res.json({ authUrl });
  } catch (err: any) {
    console.error(`[api/integrations/${id}/auth]`, err.message);
    res.status(500).json({ error: err.message || 'Failed to get auth URL' });
  }
});

/**
 * Return the credential field spec for an integration so the UI can render
 * the correct form. Field list only — never validator, never existing values.
 */
app.get('/api/integrations/:id/schema', requireAuthApi, (req, res) => {
  const { id } = req.params;
  const meta = INTEGRATION_CATALOG.find(i => i.id === id);
  if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });
  if (meta.authType !== 'apikey' && meta.authType !== 'credentials') {
    return res.status(400).json({ error: 'Schema only available for apikey/credentials integrations' });
  }
  res.json({
    integrationId: id,
    fields: getCredentialFields(id),
  });
});

/**
 * Return guidance content for `partner` / coming-soon integrations whose
 * connection is out-of-band. The UI shows this in place of a form.
 */
app.get('/api/integrations/:id/guidance', requireAuthApi, (req, res) => {
  const { id } = req.params;
  const meta = INTEGRATION_CATALOG.find(i => i.id === id);
  if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });
  res.json({
    integrationId: id,
    name:          meta.name,
    onboardingComplexity: meta.onboardingComplexity ?? 'instant',
    guidance:      meta.guidance ?? 'This integration is coming soon.',
    docsUrl:       meta.docsUrl ?? null,
  });
});

app.post('/api/integrations/:id/credentials', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { tenantId } = req.session.user!;
  const meta = INTEGRATION_CATALOG.find(i => i.id === id);
  if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });
  if (meta.authType !== 'apikey' && meta.authType !== 'credentials') {
    return res.status(400).json({ error: 'Integration does not accept credentials' });
  }

  const schema = getCredentialSchema(id) ?? getGenericApiKeySchema();
  const allowedKeys = new Set(schema.fields.map(f => f.key));

  // Whitelist-filter the body to only the fields declared in the schema
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const creds: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (allowedKeys.has(key) && typeof raw[key] === 'string') {
      creds[key] = (raw[key] as string).trim();
    }
  }

  // Live validation — rejects bad keys before we persist anything
  try {
    const result = await schema.validate(creds);
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'Credential validation failed' });
    }
  } catch (err: any) {
    return res.status(502).json({ error: `Validation call failed: ${err.message || err}` });
  }

  try {
    await saveCredentials(tenantId, id, creds);
    await markConnected(tenantId, id, {}); // never store raw creds in config
    syncIntegrationBackground(tenantId, id);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/integrations/${id}/credentials]`, err.message);
    res.status(500).json({ error: 'Failed to save credentials' });
  }
});

app.delete('/api/integrations/:id', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { tenantId } = req.session.user!;

  try {
    // Delete encrypted credentials if any, then drop the integration record
    await deleteCredentials(tenantId, id);
    await markDisconnected(tenantId, id);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/integrations/${id} DELETE]`, err.message);
    res.status(500).json({ error: 'Failed to disconnect integration' });
  }
});

// ---------------------------------------------------------------------------
// Email accounts API — per-inbox CRUD (many inboxes per tenant)
// ---------------------------------------------------------------------------

app.get('/api/accounts', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const [accounts, counts] = await Promise.all([
      listAccountsByTenant(tenantId),
      emailCountsByAccount(tenantId),
    ]);
    res.json(accounts.map(a => ({
      accountId:    a.accountId,
      address:      a.address,
      provider:     a.provider,
      isConnected:  a.isConnected,
      connectedAt:  a.connectedAt,
      lastSyncAt:   a.lastSyncAt,
      messageCount: counts[a.accountId] ?? 0,
      ...(a.needsReauth ? { needsReauth: true, reauthReason: a.reauthReason } : {}),
    })));
  } catch (err: any) {
    console.error('[api/accounts]', err.message);
    res.status(500).json({ error: 'Failed to list accounts' });
  }
});

app.get('/api/accounts/gmail/add', requireAuthApi, (req, res) => {
  try {
    const authUrl = getGoogleAddInboxAuthUrl(req.session);
    res.json({ authUrl });
  } catch (err: any) {
    console.error('[api/accounts/gmail/add]', err.message);
    res.status(500).json({ error: err.message || 'Failed to start add-inbox flow' });
  }
});

app.post('/api/accounts/:accountId/reconnect', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { accountId } = req.params;
  try {
    const account = await getAccountById(tenantId, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    if (account.provider !== 'gmail') {
      return res.status(501).json({ error: 'Reconnect not yet implemented for provider: ' + account.provider });
    }
    const authUrl = getGoogleReconnectAuthUrl(req.session, accountId);
    res.json({ authUrl });
  } catch (err: any) {
    console.error(`[api/accounts/${accountId}/reconnect]`, err.message);
    res.status(500).json({ error: err.message || 'Failed to start reconnect flow' });
  }
});

app.post('/api/accounts/:accountId/resync', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { accountId } = req.params;
  try {
    const account = await getAccountById(tenantId, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    if (!account.isConnected) return res.status(400).json({ error: 'Account is disconnected — reconnect first' });
    syncIntegrationBackground(tenantId, account.provider, accountId);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/accounts/${accountId}/resync]`, err.message);
    res.status(500).json({ error: 'Failed to queue resync' });
  }
});

app.delete('/api/accounts/:accountId', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { accountId } = req.params;
  try {
    const account = await getAccountById(tenantId, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    await disconnectAccount(tenantId, accountId);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/accounts/${accountId} DELETE]`, err.message);
    res.status(500).json({ error: 'Failed to disconnect account' });
  }
});

// ---------------------------------------------------------------------------
// Me (session user + onboarding status)
// ---------------------------------------------------------------------------

app.get('/api/me', requireAuthApi, async (req, res) => {
  const { tenantId, personId, name, email, picture } = req.session.user!;
  try {
    const tenant = await getTenant(tenantId);
    res.json({
      tenantId,
      personId,
      name,
      email,
      picture: picture ?? null,
      orgName: tenant?.orgName ?? '',
      industry: tenant?.industry ?? '',
      onboardingStatus: tenant?.onboardingStatus ?? 'new',
      connectedIntegrations: tenant?.connectedIntegrations ?? [],
    });
  } catch (err: any) {
    console.error('[api/me]', err.message);
    res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

// ---------------------------------------------------------------------------
// Email API
// ---------------------------------------------------------------------------

app.get('/api/emails', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const limit = Math.min(parseInt(req.query.limit as string || '50', 10), 100);
  const unreadOnly = req.query.unread_only === 'true';
  try {
    const { emailsCol } = await import('./core/db/mongo.js');
    const col = await emailsCol(tenantId);
    const filter: any = {};
    if (unreadOnly) filter.isRead = false;
    const [emails, unread] = await Promise.all([
      col.find(filter, {
        projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                      snippet: 1, receivedAt: 1, isRead: 1, isStarred: 1, labels: 1,
                      source: 1 },
        sort: { receivedAt: -1 },
        limit,
      }).toArray(),
      col.countDocuments({ isRead: false }),
    ]);
    res.json({ emails, unread, total: await col.countDocuments() });
  } catch (err: any) {
    console.error('[api/emails]', err.message);
    res.status(500).json({ error: 'Failed to fetch emails' });
  }
});

app.get('/api/emails/:messageId', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const { emailsCol } = await import('./core/db/mongo.js');
    const col = await emailsCol(tenantId);
    const email = await col.findOne(
      { messageId: req.params.messageId },
      { projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                      toAddresses: 1, receivedAt: 1, bodyText: 1, snippet: 1, labels: 1, isRead: 1,
                      source: 1 } },
    );
    if (!email) return res.status(404).json({ error: 'Email not found' });
    // Truncate body to avoid huge payloads
    if (email.bodyText && (email.bodyText as string).length > 6000) {
      (email as any).bodyText = (email.bodyText as string).slice(0, 6000) + '\n[truncated]';
    }
    res.json(email);
  } catch (err: any) {
    console.error('[api/emails/:id]', err.message);
    res.status(500).json({ error: 'Failed to fetch email' });
  }
});

app.post('/api/emails/:messageId/reply', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const body = (req.body?.body ?? '') as string;
  if (!body || typeof body !== 'string' || !body.trim()) {
    return res.status(400).json({ error: 'body is required' });
  }
  try {
    const { emailsCol } = await import('./core/db/mongo.js');
    const col = await emailsCol(tenantId);
    const email = await col.findOne(
      { messageId: req.params.messageId },
      { projection: { source: 1, accountId: 1, messageId: 1 } },
    );
    if (!email) return res.status(404).json({ error: 'Email not found' });

    if (email.source === 'gmail') {
      const { sendGmailReply } = await import('./integrations/connectors/gmail/index.js');
      const result = await sendGmailReply(tenantId, email.accountId as string, email.messageId as string, body.trim());
      return res.json({ ok: true, sentMessageId: result.sentMessageId, threadId: result.threadId });
    }

    return res.status(501).json({ error: `Send not implemented for source: ${email.source}` });
  } catch (err: any) {
    console.error('[api/emails/:id/reply]', err.message);
    res.status(500).json({ error: err.message || 'Failed to send reply' });
  }
});

// ---------------------------------------------------------------------------
// Agent API
// ---------------------------------------------------------------------------

app.get('/api/agents', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const agents = await getAgentList(tenantId);
    res.json(agents);
  } catch (err: any) {
    console.error('[api/agents]', err.message);
    res.status(500).json({ error: 'Failed to fetch agents' });
  }
});

app.post('/api/chat', requireAuthApi, async (req, res) => {
  const { tenantId, personId } = req.session.user!;
  const { message, agentId, history = [] } = req.body as {
    message: string;
    agentId: string;
    history?: Array<{ role: string; content: string }>;
  };

  if (!message || !agentId) {
    return res.status(400).json({ error: 'message and agentId are required' });
  }

  // SSE headers — keep connection open while agent works
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (event: object) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    const agentConfig = await getAgentConfig(tenantId, agentId);
    if (!agentConfig) {
      send({ type: 'error', message: `Agent not found: ${agentId}` });
      res.end();
      return;
    }

    const tenant = await getTenant(tenantId);
    const tools = getToolsForIntegrations(tenant?.connectedIntegrations ?? []);

    await runAgentStream(agentConfig, tools, message, history, tenantId, personId, send);
  } catch (err: any) {
    console.error('[api/chat]', err.message);
    send({ type: 'error', message: 'Chat failed' });
  }

  res.end();
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', product: 'contra', version: '0.1.0' });
});

// ---------------------------------------------------------------------------
// Global error handler
// ---------------------------------------------------------------------------

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[express-error]', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

process.on('unhandledRejection', (reason: any) => {
  console.error('[unhandledRejection] Non-fatal:', reason?.message ?? reason);
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function start() {
  try {
    await ensureIndexes();
    console.log(`[contra] BUILD_HASH=${BUILD_HASH}`);
    app.listen(PORT, () => {
      console.log(`[contra] Listening on port ${PORT}`);
    });
  } catch (err: any) {
    console.error('[contra] Startup failed:', err.message);
    process.exit(1);
  }
}

start();
