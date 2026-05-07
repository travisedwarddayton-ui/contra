/**
 * Redis — per-tenant key-prefix isolation
 *
 * Why prefix and not separate logical DBs:
 * - Redis logical DBs cap at 16 (SELECT 0..15). Cannot scale to N tenants.
 * - Per-tenant Redis instances are operationally infeasible at SMB scale.
 * - Key prefixing is the industry-standard isolation primitive for multi-tenant
 *   Redis. BullMQ supports it natively via the `prefix` option on Queue/Worker.
 *
 * The prefix is structurally enforced at the `tenantPrefix()` boundary — every
 * key derived from this helper carries `tenant:<tenantId>:`. No code path
 * constructs a Redis key without going through `tenantKey()` or
 * `bullmqPrefixForTenant()`.
 *
 * See: docs/architecture/bricks/data-model-multitenancy.md §"Redis isolation"
 */

import IORedis, { type Redis, type RedisOptions } from 'ioredis';

// ---------------------------------------------------------------------------
// Connection — single shared client per process; tenant isolation via keys
// ---------------------------------------------------------------------------

let _client: Redis | null = null;

/**
 * BullMQ requires a connection where blocking commands won't get hijacked by
 * a shared pool, so the BullMQ-style connection options are returned for
 * callers that build their own Queue/Worker instances. Application-level reads
 * use the shared `getRedis()` client.
 */
export function getRedisOptions(): RedisOptions {
  const url = process.env.REDIS_URL;
  if (url) {
    // Parse URL form (redis://[:password@]host:port[/db])
    const u = new URL(url);
    return {
      host: u.hostname,
      port: parseInt(u.port || '6379', 10),
      ...(u.password ? { password: u.password } : {}),
      // BullMQ requires this set to null on the connection it uses.
      maxRetriesPerRequest: null,
    };
  }
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
    maxRetriesPerRequest: null,
  };
}

export function getRedis(): Redis {
  if (_client) return _client;
  _client = new IORedis(getRedisOptions());
  _client.on('error', (err: Error) => {
    console.error('[redis] connection error (non-fatal):', err.message);
  });
  return _client;
}

// ---------------------------------------------------------------------------
// Tenant isolation primitives
// ---------------------------------------------------------------------------

/**
 * The single source of truth for the per-tenant key prefix. Every Redis key
 * that touches tenant-scoped data MUST go through this helper or
 * `bullmqPrefixForTenant()`.
 */
export function tenantPrefix(tenantId: string): string {
  // Mirrors Mongo's underscore convention so prefixes are easy to grep across
  // datastores during incident response.
  return `tenant:${tenantId.replace(/-/g, '_')}:`;
}

/**
 * Build a fully-qualified, tenant-namespaced key.
 *   tenantKey(t, 'cache', 'cards', cardId) → 'tenant:<t>:cache:cards:<cardId>'
 */
export function tenantKey(tenantId: string, ...parts: string[]): string {
  return tenantPrefix(tenantId) + parts.join(':');
}

/**
 * BullMQ takes a `prefix` option on Queue and Worker that namespaces all
 * the queue's internal keys (waiting list, active list, jobs, etc.). Pass
 * the result of this helper as `{ prefix: bullmqPrefixForTenant(tenantId) }`.
 *
 * The trailing colon is intentionally absent — BullMQ inserts its own
 * separator between prefix and queue name.
 */
export function bullmqPrefixForTenant(tenantId: string): string {
  // BullMQ convention: `bull` is the conventional inner prefix; we wrap it
  // with the tenant namespace so a queue's full key tree is:
  //   tenant:<id>:bull:<queueName>:waiting
  //   tenant:<id>:bull:<queueName>:active
  //   ...
  return `${tenantPrefix(tenantId)}bull`;
}

// ---------------------------------------------------------------------------
// Tenant lifecycle
// ---------------------------------------------------------------------------

/**
 * Provision Redis state for a new tenant. Currently a no-op for keys (BullMQ
 * creates queues lazily on first job), but writes a sentinel so audits can
 * confirm the tenant has been registered with the Redis layer.
 *
 * Called from `tenant.ts:createTenant` alongside `initTenantMongoDb` and
 * `initTenantGraph` so all three datastores are provisioned synchronously
 * before sign-in completes.
 */
export async function initTenantRedis(tenantId: string): Promise<void> {
  const r = getRedis();
  const sentinelKey = tenantKey(tenantId, 'meta', 'createdAt');
  const existing = await r.get(sentinelKey);
  if (!existing) {
    await r.set(sentinelKey, new Date().toISOString());
  }
  console.log(`[redis] Tenant namespace initialized: ${tenantPrefix(tenantId)} (sentinel ${sentinelKey})`);
}

/**
 * Destroy all Redis keys for a tenant. Used by tenant deletion (deferred to v2).
 * Uses SCAN+DEL rather than KEYS to avoid blocking the server.
 *
 * @returns number of keys deleted
 */
export async function deleteTenantRedis(tenantId: string): Promise<number> {
  const r = getRedis();
  const pattern = tenantPrefix(tenantId) + '*';
  let cursor = '0';
  let deleted = 0;
  do {
    const [next, keys] = await r.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) {
      deleted += await r.del(...keys);
    }
  } while (cursor !== '0');
  console.log(`[redis] Tenant namespace deleted: ${tenantPrefix(tenantId)} (${deleted} keys)`);
  return deleted;
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

export async function closeRedis(): Promise<void> {
  if (_client) {
    await _client.quit();
    _client = null;
  }
}
