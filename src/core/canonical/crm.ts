/**
 * Canonical CRM schema
 * Source systems: Salesforce, HubSpot
 *
 * MongoDB:  crm_deals, crm_accounts, crm_contacts, crm_activities collections
 * FalkorDB: Deal, CRMAccount, CRMContact, Activity nodes
 * FK:       dealId, accountId, contactId, activityId — same values in both stores
 */

export type CRMSource = 'salesforce' | 'hubspot';

// ── CRM Account (company/organisation) ───────────────────────────────────────

export interface CanonicalCRMAccount {
  // ── Identity ─────────────────────────────────────────────────────────────
  accountId: string;          // PK — provider account/company ID
  source: CRMSource;

  // ── Profile ──────────────────────────────────────────────────────────────
  name: string;
  domain: string | null;      // website domain e.g. 'acme.com'
  industry: string | null;
  type: 'prospect' | 'customer' | 'partner' | 'vendor' | 'other' | null;

  // ── Size & revenue ───────────────────────────────────────────────────────
  annualRevenue: number | null;
  employees: number | null;
  currency: string | null;

  // ── Location ─────────────────────────────────────────────────────────────
  city: string | null;
  state: string | null;
  country: string | null;

  // ── Ownership ────────────────────────────────────────────────────────────
  ownerId: string | null;
  ownerName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ── CRM Contact (individual) ──────────────────────────────────────────────────

export interface CanonicalCRMContact {
  // ── Identity ─────────────────────────────────────────────────────────────
  contactId: string;          // PK
  accountId: string | null;   // FK → CRMAccount.accountId
  source: CRMSource;

  // ── Profile ──────────────────────────────────────────────────────────────
  firstName: string | null;
  lastName: string | null;
  fullName: string;
  email: string | null;
  phone: string | null;
  title: string | null;
  department: string | null;

  // ── Lifecycle ────────────────────────────────────────────────────────────
  lifecycleStage: 'subscriber' | 'lead' | 'mql' | 'sql' | 'opportunity' | 'customer' | 'evangelist' | null;
  ownerId: string | null;
  ownerName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ── Deal / Opportunity ────────────────────────────────────────────────────────

export type DealStage =
  | 'prospecting'
  | 'qualification'
  | 'proposal'
  | 'negotiation'
  | 'closed_won'
  | 'closed_lost'
  | string;                   // providers use custom stage names — store as-is too

export interface CanonicalDeal {
  // ── Identity ─────────────────────────────────────────────────────────────
  dealId: string;             // PK
  accountId: string | null;   // FK → CRMAccount.accountId
  source: CRMSource;

  // ── Deal details ─────────────────────────────────────────────────────────
  name: string;
  stage: DealStage;
  stageNormalised: DealStage; // mapped to canonical enum above
  amount: number | null;
  currency: string | null;
  probability: number | null; // 0–100
  closeDate: Date | null;

  // ── Ownership ────────────────────────────────────────────────────────────
  ownerId: string | null;
  ownerName: string | null;
  teamId: string | null;

  // ── Timestamps ───────────────────────────────────────────────────────────
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
}

// ── Activity ──────────────────────────────────────────────────────────────────

export type ActivityType = 'call' | 'email' | 'meeting' | 'task' | 'note' | 'other';

export interface CanonicalActivity {
  // ── Identity ─────────────────────────────────────────────────────────────
  activityId: string;         // PK
  dealId: string | null;      // FK → Deal.dealId
  accountId: string | null;   // FK → CRMAccount.accountId
  contactId: string | null;   // FK → CRMContact.contactId
  source: CRMSource;

  // ── Activity details ─────────────────────────────────────────────────────
  type: ActivityType;
  subject: string | null;
  description: string | null;
  outcome: string | null;     // e.g. 'Connected', 'Left voicemail'
  durationMinutes: number | null;

  // ── Timing ───────────────────────────────────────────────────────────────
  scheduledAt: Date | null;
  completedAt: Date | null;
  isCompleted: boolean;
  ownerId: string | null;
  ownerName: string | null;
}
