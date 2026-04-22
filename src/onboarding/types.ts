export type OnboardingStep = 'org_setup' | 'integrations' | 'complete';

export interface OnboardingState {
  tenantId: string;
  currentStep: OnboardingStep;
  orgName: string;
  industry: string;
  connectedCount: number;
  completedAt: Date | null;
}
