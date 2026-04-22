import { v4 as uuidv4 } from 'uuid';
import { personsCol, initTenantMongoDb } from './db/mongo.js';
import { initTenantGraph } from './db/graph.js';
import type { Person, OnboardingStatus } from './types.js';

// ---------------------------------------------------------------------------
// Get tenant by tenantId
// ---------------------------------------------------------------------------

export async function getTenant(tenantId: string): Promise<Person | null> {
  const col = await personsCol();
  return col.findOne({ tenantId }, { projection: { _id: 0 } });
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

  // Provision the tenant's dedicated databases
  await initTenantMongoDb(tenantId);
  await initTenantGraph(tenantId);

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
