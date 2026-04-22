import { onboardingCol } from '../core/db/mongo.js';
import { getConnectedIntegrations } from '../integrations/registry.js';
import type { OnboardingState, OnboardingStep } from './types.js';

// ---------------------------------------------------------------------------
// Get current onboarding state
// One onboarding document per tenant DB — no tenantId filter needed.
// ---------------------------------------------------------------------------

export async function getOnboardingState(tenantId: string): Promise<OnboardingState | null> {
  const col = await onboardingCol(tenantId);
  const doc = await col.findOne({}, { projection: { _id: 0 } });
  if (!doc) return null;

  const connected = await getConnectedIntegrations(tenantId);

  return {
    tenantId,
    currentStep: doc.currentStep as OnboardingStep,
    orgName: (doc.orgName as string) || '',
    industry: (doc.industry as string) || '',
    connectedCount: connected.length,
    completedAt: (doc.completedAt as Date) || null,
  };
}

// ---------------------------------------------------------------------------
// Save org setup (step 1)
// ---------------------------------------------------------------------------

export async function saveOrgSetup(
  tenantId: string,
  orgName: string,
  industry: string,
): Promise<void> {
  const col = await onboardingCol(tenantId);
  await col.updateOne(
    {},
    {
      $set: {
        tenantId,       // kept for debuggability
        orgName,
        industry,
        currentStep: 'integrations' as OnboardingStep,
        updatedAt: new Date(),
      },
      $setOnInsert: {
        completedAt: null,
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
}

// ---------------------------------------------------------------------------
// Mark onboarding complete
// ---------------------------------------------------------------------------

export async function markComplete(tenantId: string): Promise<void> {
  const col = await onboardingCol(tenantId);
  const now = new Date();
  await col.updateOne(
    {},
    {
      $set: {
        currentStep: 'complete' as OnboardingStep,
        completedAt: now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
}
