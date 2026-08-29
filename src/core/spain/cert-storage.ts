/**
 * Spain Autónomo digital certificate — per-tenant FNMT-RCM/CERES PKCS#12 (.p12).
 *
 * MULTITENANT by design (hundreds of users, one cert each): every user uploads
 * their OWN cert, stored in their DEDICATED per-tenant Valkey (Redis) keyspace
 *   tenant:<tenantId>:spain:cert
 * AES-256-GCM encrypted, never shared across tenants. The key never leaves the
 * tenant's namespace.
 *
 * Hand-off: any of that tenant's agents calls loadSpainCert(tenantId) to obtain
 * the cert for AEAT (Hacienda) / DEHU notifications / Seguridad Social / Verifactu
 * signing — the agent ecosystem's shared (within-tenant) Spanish identity.
 *
 * Reuses the proven PKCS#12 parser (core/holded/cert-storage.parsePfxCert) and
 * the platform AES-256-GCM helpers — no new crypto.
 */

import { getRedis, tenantKey } from '../db/redis.js';
import { encryptToken, decryptToken } from '../db/mongo.js';
import { parsePfxCert, type CertMetadata, type ParsedCert } from '../holded/cert-storage.js';

export const SPAIN_AUTONOMO_INTEGRATION_ID = 'spain_autonomo';

const certKey = (tenantId: string) => tenantKey(tenantId, 'spain', 'cert');

function toMetadata(parsed: ParsedCert): CertMetadata {
  const { passphraseValid, ...meta } = parsed;   // strip the parse-only flag
  void passphraseValid;
  return meta;
}

export interface LoadedSpainCert {
  pfxBase64: string;
  passphrase: string;
  metadata: CertMetadata;
}

/** Upload/rotate a tenant's Spanish cert. Throws if the .p12/passphrase is invalid. */
export async function saveSpainCert(
  tenantId: string,
  pfxBase64: string,
  passphrase: string,
): Promise<CertMetadata> {
  const metadata = toMetadata(parsePfxCert(pfxBase64, passphrase));
  const blob = JSON.stringify({ pfxBase64, passphrase, metadata } satisfies LoadedSpainCert);
  await getRedis().set(certKey(tenantId), encryptToken(blob));
  return metadata;
}

/** Load a tenant's decrypted cert — for agent tools authenticating to AEAT. */
export async function loadSpainCert(tenantId: string): Promise<LoadedSpainCert | null> {
  const enc = await getRedis().get(certKey(tenantId));
  if (!enc) return null;
  try {
    return JSON.parse(decryptToken(enc)) as LoadedSpainCert;
  } catch {
    return null;   // corrupt/rotated key material — treat as absent
  }
}

/** Non-secret cert status (NIF, validity) — safe to surface in API responses. */
export async function getSpainCertStatus(tenantId: string): Promise<CertMetadata | null> {
  const c = await loadSpainCert(tenantId);
  return c?.metadata ?? null;
}

export async function clearSpainCert(tenantId: string): Promise<void> {
  await getRedis().del(certKey(tenantId));
}

export async function hasSpainCert(tenantId: string): Promise<boolean> {
  return (await getRedis().exists(certKey(tenantId))) === 1;
}

// ---------------------------------------------------------------------------
// Profile input — taxpayer-supplied fields AEAT gates behind a signed trámite
// (régimen IRPF/IVA, IAE epígrafe). User-confirmed, per-tenant, feeds the
// lever audit. Stored alongside the cert in the tenant's Valkey namespace.
// ---------------------------------------------------------------------------
const inputKey = (tenantId: string) => tenantKey(tenantId, 'spain', 'profile-input');

export interface SpainProfileInput {
  regimenIrpf?: string;   // e.g. "Estimación directa simplificada" | "Estimación objetiva" | "Beckham (Modelo 151)"
  regimenIva?: string;    // e.g. "Régimen general" | "Recargo de equivalencia"
  iaeEpigrafe?: string;   // e.g. "763 — Programadores y analistas"
  altaDate?: string;      // ISO date of alta en autónomos
}

export async function saveSpainProfileInput(tenantId: string, input: SpainProfileInput): Promise<void> {
  const existing = (await loadSpainProfileInput(tenantId)) ?? {};
  const merged = { ...existing, ...input };
  await getRedis().set(inputKey(tenantId), JSON.stringify(merged));
}

export async function loadSpainProfileInput(tenantId: string): Promise<SpainProfileInput | null> {
  const raw = await getRedis().get(inputKey(tenantId));
  if (!raw) return null;
  try { return JSON.parse(raw) as SpainProfileInput; } catch { return null; }
}
