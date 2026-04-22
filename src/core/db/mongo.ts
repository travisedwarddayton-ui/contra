import { MongoClient, type Db, type Collection } from 'mongodb';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import type {
  Person,
  EmailAccount,
  OAuthToken,
  ConnectedIntegration,
  AgentConfig,
  EmailAccountRegistryEntry,
} from '../types.js';
import { ENTITIES } from './schema.js';

// ---------------------------------------------------------------------------
// Database naming
// ---------------------------------------------------------------------------
//
//  contra_system             — global: persons, sessions
//  contra_<tenantId_safe>    — per tenant: everything else
//
// Isolation at the database level means no tenantId filter needed on queries
// inside tenant collections — the DB boundary is the security perimeter.
// tenantId is still stored in documents for debuggability and data dumps.

const SYSTEM_DB = 'contra_system';

export function tenantDbName(tenantId: string): string {
  // UUIDs → replace hyphens; result: contra_550e8400_e29b_41d4_...
  return `contra_${tenantId.replace(/-/g, '_')}`;
}

// ---------------------------------------------------------------------------
// Client singleton — one MongoClient, many Db handles
// ---------------------------------------------------------------------------

let _client: MongoClient | null = null;

async function getClient(): Promise<MongoClient> {
  if (_client) return _client;

  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI env var is required');

  _client = new MongoClient(uri);
  await _client.connect();
  return _client;
}

// ---------------------------------------------------------------------------
// DB accessors
// ---------------------------------------------------------------------------

async function systemDb(): Promise<Db> {
  return (await getClient()).db(SYSTEM_DB);
}

async function tenantDb(tenantId: string): Promise<Db> {
  return (await getClient()).db(tenantDbName(tenantId));
}

// ---------------------------------------------------------------------------
// System collections (no tenantId param)
// ---------------------------------------------------------------------------

export async function personsCol(): Promise<Collection<Person>> {
  return (await systemDb()).collection<Person>('persons');
}

export async function emailAccountRegistryCol(): Promise<Collection<EmailAccountRegistryEntry>> {
  return (await systemDb()).collection<EmailAccountRegistryEntry>('email_account_registry');
}

// ---------------------------------------------------------------------------
// Tenant collections (tenantId routes to the right DB)
// ---------------------------------------------------------------------------

export async function emailAccountsCol(tenantId: string): Promise<Collection<EmailAccount>> {
  return (await tenantDb(tenantId)).collection<EmailAccount>('email_accounts');
}

export async function oauthTokensCol(tenantId: string): Promise<Collection<OAuthToken>> {
  return (await tenantDb(tenantId)).collection<OAuthToken>('oauth_tokens');
}

export async function integrationsCol(tenantId: string): Promise<Collection<ConnectedIntegration>> {
  return (await tenantDb(tenantId)).collection<ConnectedIntegration>('connected_integrations');
}

export async function agentConfigsCol(tenantId: string): Promise<Collection<AgentConfig>> {
  return (await tenantDb(tenantId)).collection<AgentConfig>('agent_configs');
}

export async function onboardingCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('onboarding');
}

export async function emailsCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('emails');
}

export async function getTenantDb(tenantId: string) {
  return tenantDb(tenantId);
}

// ---------------------------------------------------------------------------
// System DB indexes — called once at startup
// ---------------------------------------------------------------------------

export async function ensureIndexes(): Promise<void> {
  const db = await systemDb();
  const persons = db.collection('persons');
  await persons.createIndex({ personId: 1 }, { unique: true });
  await persons.createIndex({ primaryEmail: 1 }, { unique: true });

  const registry = db.collection('email_account_registry');
  await registry.createIndex({ address: 1 }, { unique: true });
  await registry.createIndex({ tenantId: 1 });

  console.log('[mongo] System indexes ensured on contra_system');
}

// ---------------------------------------------------------------------------
// Tenant DB initialization — called when a new tenant is created.
// Indexes are derived from ENTITIES schema so Mongo and FalkorDB stay in sync.
// ---------------------------------------------------------------------------

export async function initTenantMongoDb(tenantId: string): Promise<void> {
  const db = await tenantDb(tenantId);

  // Deduplicate: multiple entities can share a collection (e.g. OAuthToken shares email_accounts key)
  const seen = new Set<string>();

  for (const entity of ENTITIES) {
    const col = db.collection(entity.mongoCollection);

    // PK index — unique, derived from mongoKey
    if (!seen.has(`${entity.mongoCollection}:${entity.mongoKey}`)) {
      await col.createIndex({ [entity.mongoKey]: 1 }, { unique: true });
      seen.add(`${entity.mongoCollection}:${entity.mongoKey}`);
    }

    // Additional indexes declared in schema
    for (const idx of entity.mongoIndexes ?? []) {
      await col.createIndex(idx.fields, { unique: idx.unique ?? false });
    }
  }

  console.log(`[mongo] Tenant DB initialized: ${tenantDbName(tenantId)}`);
}

// ---------------------------------------------------------------------------
// Session store URI — MongoStore needs its own URL pointing to system DB
// ---------------------------------------------------------------------------

export function getSystemMongoUri(): string {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
  try {
    const u = new URL(uri);
    u.pathname = `/${SYSTEM_DB}`;
    return u.toString();
  } catch {
    // Fallback: strip everything after the port and append DB name
    return uri.replace(/\/[^/]*$/, '') + `/${SYSTEM_DB}`;
  }
}

// ---------------------------------------------------------------------------
// Token encryption / decryption — AES-256-GCM
// ---------------------------------------------------------------------------

function getEncryptionKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('ENCRYPTION_KEY must be a 64-char hex string (32 bytes)');
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Encrypt a plaintext token string.
 * Returns: `iv:authTag:ciphertext` — all hex-encoded.
 */
export function encryptToken(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt a token produced by encryptToken.
 */
export function decryptToken(encrypted: string): string {
  const key = getEncryptionKey();
  const parts = encrypted.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted token format');

  const [ivHex, authTagHex, ciphertextHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const ciphertext = Buffer.from(ciphertextHex, 'hex');

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}
