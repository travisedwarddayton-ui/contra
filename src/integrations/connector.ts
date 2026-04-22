import type { Tool } from '../core/types.js';

// ---------------------------------------------------------------------------
// Sync result
// ---------------------------------------------------------------------------

export interface SyncResult {
  synced: number;
  embedded: number;
  errors: string[];
}

// ---------------------------------------------------------------------------
// IConnector interface
// ---------------------------------------------------------------------------

export interface IConnector {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly authType: 'oauth2' | 'apikey' | 'credentials';

  // For oauth2 integrations
  getAuthUrl?(tenantId: string, userId: string): string;
  handleCallback?(tenantId: string, userId: string, code: string): Promise<void>;

  // For apikey/credentials integrations
  validateCredentials?(tenantId: string, creds: Record<string, string>): Promise<boolean>;
  saveCredentials?(tenantId: string, creds: Record<string, string>): Promise<void>;

  // Shared
  isConnected(tenantId: string): Promise<boolean>;
  sync(tenantId: string): Promise<SyncResult>;
  disconnect(tenantId: string): Promise<void>;
  getTools(): Tool[];
}
