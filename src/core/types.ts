export type OnboardingStatus = 'new' | 'org_setup' | 'integrating' | 'active';

export interface Person {
  tenantId: string;        // UUID — PK, = FalkorDB db suffix
  personId: string;        // OAuth sub (Google/MS user ID)
  name: string;
  primaryEmail: string;
  provider: 'google' | 'microsoft';
  onboardingStatus: OnboardingStatus;
  connectedIntegrations: string[];  // integration IDs
  orgName: string;
  industry: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailAccount {
  tenantId: string;
  accountId: string;       // UUID
  address: string;
  provider: 'gmail' | 'outlook';
  isConnected: boolean;    // false after explicit disconnect (emails retained)
  connectedAt: Date;
  lastSyncAt: Date | null;
  needsReauth?: boolean;   // refresh token failed — user must re-consent
  reauthReason?: string;   // last refresh-failure reason (for display)
}

export interface OAuthToken {
  tenantId: string;
  accountId: string;
  provider: 'gmail' | 'outlook';
  accessToken: string;     // AES-256-GCM encrypted
  refreshToken: string;    // AES-256-GCM encrypted
  expiryDate: number;      // ms timestamp
  updatedAt: Date;
}

export interface ConnectedIntegration {
  tenantId: string;
  integrationId: string;
  connectedAt: Date;
  lastSyncAt: Date | null;
  config: Record<string, any>;  // integration-specific stored config (no secrets)
}

/**
 * System-level registry of every email address attached to any tenant.
 * Used to reject 409 when a user tries to add an inbox that belongs elsewhere.
 * One row per connected address; removed on disconnect (so addresses free up).
 */
export interface EmailAccountRegistryEntry {
  address: string;         // unique PK across the whole system
  tenantId: string;
  accountId: string;
  provider: 'gmail' | 'outlook';
  createdAt: Date;
}

export interface AgentConfig {
  tenantId: string;
  agentId: string;
  name: string;
  icon: string;
  hint: string;
  systemPrompt: string;
  model: string;
  temperature: number;
  maxTurns: number;
  toolIds: string[];
  autoBrief: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PersonSession {
  tenantId: string;
  personId: string;
  name: string;
  email: string;
  picture?: string;
}

export type IntegrationCategory =
  | 'email'
  | 'comms'
  | 'pos'
  | 'finance'
  | 'payments'
  | 'banking'
  | 'crm'
  | 'data'
  | 'marketing'
  | 'reviews'
  | 'delivery'
  | 'reservations'
  | 'scheduling'
  | 'docs'
  | 'hr'
  | 'ecommerce';

export type IntegrationAuthType =
  | 'oauth2'
  | 'apikey'
  | 'credentials'
  | 'partner'           // requires off-platform approval before connection is possible
  | 'agent';            // rev-4: integration is owned by a LangGraph agent (stripe-agent, etc.) — see ADR 0001

export type OnboardingComplexity =
  | 'instant'           // user clicks connect and is done (OAuth + personal account)
  | 'oauth-review'      // OAuth but the provider requires app review for production scopes
  | 'partner-approval'  // external approval/contract required (Glovo, WhatsApp BSP, Just Eat)
  | 'cert-install';     // certificate-based (AEAT SII / Verifactu)

export interface IntegrationMeta {
  id:          string;
  name:        string;
  icon:        string;
  description: string;
  authType:    IntegrationAuthType;
  category:    IntegrationCategory;
  comingSoon:  boolean;

  // Added metadata for richer UX + filtering
  onboardingComplexity?: OnboardingComplexity;
  countryHint?:          string;     // ISO-3166 alpha-2, e.g. 'ES' — flagged in UI for SMB relevance
  tags?:                 string[];   // searchable aliases: e.g. Stripe → ['payments','online','subscriptions']
  docsUrl?:              string;     // provider's developer documentation
  /**
   * For `partner` authType (or any integration with complex onboarding),
   * multi-line guidance shown to the user in place of a credential form.
   * Plaintext; the UI wraps each line in a paragraph.
   */
  guidance?:             string;
  /**
   * True for non-OAuth providers that ship an AgenticLoginExtractor
   * (src/core/agentic-login/<id>.ts). The wizard opens a popup → user
   * signs in to the provider directly → agent extracts API credentials.
   * The user never has to know what an API key is.
   */
  agenticLogin?:         boolean;
  /**
   * Pin this integration to the top of the marketplace grid. Used for
   * geo/vertical-specific spotlights (e.g. Spanish hospitality POSes for
   * a Spain-focused tenant) without baking ordering into the catalog
   * array order itself.
   */
  featured?:             boolean;
}

export interface Tool {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}
