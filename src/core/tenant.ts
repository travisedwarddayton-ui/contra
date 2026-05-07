import { v4 as uuidv4 } from 'uuid';
import { personsCol, initTenantMongoDb } from './db/mongo.js';
import { initTenantGraph } from './db/graph.js';
import { initTenantRedis } from './db/redis.js';
import type { Person, OnboardingStatus } from './types.js';

// ---------------------------------------------------------------------------
// Get tenant by tenantId
// ---------------------------------------------------------------------------

export async function getTenant(tenantId: string): Promise<Person | null> {
  const col = await personsCol();
  return col.findOne({ tenantId }, { projection: { _id: 0 } });
}

// ---------------------------------------------------------------------------
// Migration: re-run init for every existing tenant.
// All three init functions are idempotent (createIndex is no-op if it exists,
// graph CREATE INDEX errors are swallowed, redis sentinel is checked-then-set),
// so this is safe to call on every startup. It ensures schema drift never
// silently leaves an existing tenant under-provisioned.
// ---------------------------------------------------------------------------

export async function ensureAllTenantsInitialized(): Promise<void> {
  const col = await personsCol();
  const tenants = await col
    .find({}, { projection: { tenantId: 1, primaryEmail: 1 } })
    .toArray();

  if (tenants.length === 0) {
    console.log('[tenant] No existing tenants to re-initialize.');
    return;
  }

  for (const t of tenants) {
    if (!t.tenantId) continue;
    await initTenantMongoDb(t.tenantId);
    await initTenantGraph(t.tenantId);
    await initTenantRedis(t.tenantId);
  }
  console.log(`[tenant] Re-initialized ${tenants.length} existing tenant(s) across all datastores.`);
}

// ---------------------------------------------------------------------------
// Get tenant by OAuth personId
// ---------------------------------------------------------------------------

export async function getTenantByPersonId(personId: string): Promise<Person | null> {
  const col = await personsCol();
  return col.findOne({ personId }, { projection: { _id: 0 } });
}

// ---------------------------------------------------------------------------
// Create new tenant on first login
// ---------------------------------------------------------------------------

export async function createTenant(params: {
  personId: string;
  name: string;
  primaryEmail: string;
  provider: 'google' | 'microsoft';
}): Promise<Person> {
  const tenantId = uuidv4();
  const now = new Date();

  const tenant: Person = {
    tenantId,
    personId: params.personId,
    name: params.name,
    primaryEmail: params.primaryEmail,
    provider: params.provider,
    onboardingStatus: 'new',
    connectedIntegrations: [],
    orgName: '',
    industry: '',
    createdAt: now,
    updatedAt: now,
  };

  const col = await personsCol();
  await col.insertOne(tenant as any);

  // Provision the tenant's dedicated state across every datastore Contra uses.
  // All three must succeed before sign-in completes — partial provisioning
  // would leave a tenant unable to use the platform until manual repair.
  // See docs/architecture/bricks/data-model-multitenancy.md for the contract.
  await initTenantMongoDb(tenantId);   // contra_<tenantId>     (Mongo logical DB)
  await initTenantGraph(tenantId);     // db_<tenantId>         (FalkorDB graph)
  await initTenantRedis(tenantId);     // tenant:<tenantId>:    (Redis key prefix)

  console.log(`[tenant] Created tenant ${tenantId} for ${params.primaryEmail}`);
  return tenant;
}

// ---------------------------------------------------------------------------
// Get or create — called on every OAuth callback
// ---------------------------------------------------------------------------

export async function getOrCreateTenant(params: {
  personId: string;
  name: string;
  primaryEmail: string;
  provider: 'google' | 'microsoft';
}): Promise<Person> {
  const existing = await getTenantByPersonId(params.personId);
  if (existing) return existing;
  return createTenant(params);
}

// ---------------------------------------------------------------------------
// Update onboarding status
// ---------------------------------------------------------------------------

export async function setOnboardingStatus(
  tenantId: string,
  status: OnboardingStatus,
): Promise<void> {
  const col = await personsCol();
  await col.updateOne(
    { tenantId },
    { $set: { onboardingStatus: status, updatedAt: new Date() } },
  );
}

// ---------------------------------------------------------------------------
// Update org profile
// ---------------------------------------------------------------------------

export async function updateOrgProfile(
  tenantId: string,
  orgName: string,
  industry: string,
): Promise<void> {
  const col = await personsCol();
  await col.updateOne(
    { tenantId },
    { $set: { orgName, industry, updatedAt: new Date() } },
  );
}

// ---------------------------------------------------------------------------
// Mark integration as connected
// ---------------------------------------------------------------------------

export async function addConnectedIntegration(
  tenantId: string,
  integrationId: string,
): Promise<void> {
  const col = await personsCol();
  await col.updateOne(
    { tenantId },
    {
      $addToSet: { connectedIntegrations: integrationId },
      $set: { updatedAt: new Date() },
    },
  );
}

// ---------------------------------------------------------------------------
// Remove integration
// ---------------------------------------------------------------------------

export async function removeConnectedIntegration(
  tenantId: string,
  integrationId: string,
): Promise<void> {
  const col = await personsCol();
  await col.updateOne(
    { tenantId },
    {
      $pull: { connectedIntegrations: integrationId },
      $set: { updatedAt: new Date() },
    },
  );
}
