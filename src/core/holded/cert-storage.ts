/**
 * Holded digital certificate storage.
 *
 * Spanish businesses use FNMT-RCM/CERES PKCS#12 (.p12 / .pfx) bundles to
 * authenticate with AEAT (Hacienda), DEHU (notifications), Seguridad Social,
 * and to sign Verifactu invoices. Cert + private key + passphrase together
 * unlock these capabilities.
 *
 * Storage:
 *   integration_credentials.fields  — secrets (encrypted at rest, AES-256-GCM):
 *     pfxBase64    — full .p12 bundle, base64-encoded
 *     passphrase   — passphrase that decrypts the .p12
 *
 *   connected_integrations.config.cert  — non-secret metadata (clear-text,
 *   safe to surface in API responses):
 *     subject          — cert CN + organization
 *     subjectNif       — Spanish NIF/CIF parsed from subject (when present)
 *     issuer           — issuing CA name
 *     serialNumber
 *     validFrom        — ISO date
 *     validTo          — ISO date
 *     daysUntilExpiry  — int, computed at upload time (refresh on next load)
 *
 * Per AP-02, this is per-tenant: every helper here threads tenantId.
 */

import { createRequire } from 'node:module';
import type * as forge from 'node-forge';
import {
  saveCredentials,
  loadCredentials,
  deleteCredentials,
} from '../integration-credentials.js';
import { getTenantDb } from '../db/mongo.js';

// node-forge ships as CommonJS with no usable ESM default — using
// createRequire keeps the import shape predictable across Node versions.
// The `import type * as forge` above gives us the namespace types; the
// runtime value comes from the require() below.
const require = createRequire(import.meta.url);
const Forge = require('node-forge') as typeof import('node-forge');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CertMetadata {
  subject:         string;
  subjectNif:      string | null;
  issuer:          string;
  serialNumber:    string;
  validFrom:       string;       // ISO 8601
  validTo:         string;       // ISO 8601
  daysUntilExpiry: number;
  isExpired:       boolean;
  hasPrivateKey:   boolean;
}

export interface ParsedCert extends CertMetadata {
  /** Indicates whether passphrase decrypted the bag(s) successfully. */
  passphraseValid: boolean;
}

// ---------------------------------------------------------------------------
// Parsing — pure function, no I/O
// ---------------------------------------------------------------------------

/**
 * Parse a PKCS#12 bundle. Throws if the bytes are not valid ASN.1 / PKCS#12,
 * OR if the passphrase is wrong (forge throws an opaque error there).
 *
 * Returns metadata fields safe to surface in API responses + passphraseValid
 * flag so callers can disambiguate "cert valid but wrong passphrase" from
 * "cert malformed".
 */
export function parsePfxCert(pfxBase64: string, passphrase: string): ParsedCert {
  let p12Asn1: forge.asn1.Asn1;
  try {
    const der = Buffer.from(pfxBase64, 'base64').toString('binary');
    p12Asn1 = Forge.asn1.fromDer(der);
  } catch (err: any) {
    throw new Error(`Cert is not valid PKCS#12 / DER ASN.1: ${err?.message ?? err}`);
  }

  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = Forge.pkcs12.pkcs12FromAsn1(p12Asn1, passphrase);
  } catch (err: any) {
    // forge's error messages on bad passphrase are opaque ("PKCS#12 MAC could
    // not be verified. Invalid password?"). Surface a clean message.
    if (/MAC|password/i.test(String(err?.message))) {
      throw new Error('Wrong passphrase for PKCS#12 bundle.');
    }
    throw new Error(`Failed to parse PKCS#12: ${err?.message ?? err}`);
  }

  // Pull the cert + key out of safeContents
  let cert: forge.pki.Certificate | null = null;
  let hasPrivateKey = false;
  for (const sc of p12.safeContents) {
    for (const bag of sc.safeBags) {
      if (bag.type === Forge.pki.oids.certBag && bag.cert) {
        // Prefer the leaf cert (one with a non-CA basicConstraints) — but
        // FNMT bundles often have only the user cert + chain CAs, and
        // forge's order varies. Take the first non-self-signed CA we see;
        // fall back to the first cert.
        const c = bag.cert;
        const isCa = c.extensions.some((e: any) => e.name === 'basicConstraints' && e.cA === true);
        if (!cert || !isCa) cert = c;
      }
      if (bag.type === Forge.pki.oids.pkcs8ShroudedKeyBag || bag.type === Forge.pki.oids.keyBag) {
        hasPrivateKey = true;
      }
    }
  }
  if (!cert) throw new Error('PKCS#12 bundle contains no X.509 certificate.');

  const subject     = stringifyAttrs(cert.subject.attributes);
  const issuer      = stringifyAttrs(cert.issuer.attributes);
  const subjectNif  = extractNif(cert.subject.attributes);
  const validFrom   = cert.validity.notBefore.toISOString();
  const validTo     = cert.validity.notAfter.toISOString();
  const now         = Date.now();
  const daysUntilExpiry = Math.floor((cert.validity.notAfter.getTime() - now) / (24 * 60 * 60_000));
  const isExpired   = cert.validity.notAfter.getTime() < now;

  return {
    subject,
    subjectNif,
    issuer,
    serialNumber:    cert.serialNumber,
    validFrom,
    validTo,
    daysUntilExpiry,
    isExpired,
    hasPrivateKey,
    passphraseValid: true,    // we got past pkcs12FromAsn1 → passphrase is good
  };
}

function stringifyAttrs(attrs: forge.pki.CertificateField[]): string {
  // Order: CN > O > OU > C — Spanish certs always have CN.
  const map = new Map<string, string>();
  for (const a of attrs) {
    if (typeof a.shortName === 'string' && typeof a.value === 'string') {
      map.set(a.shortName, a.value);
    }
  }
  return ['CN', 'O', 'OU', 'C']
    .map(k => map.has(k) ? `${k}=${map.get(k)}` : null)
    .filter(Boolean)
    .join(', ');
}

/**
 * Spanish FNMT certs encode the NIF/CIF in the CN ("APELLIDOS NOMBRE - NIF
 * 12345678Z") OR in serialNumber attribute ("IDCES-12345678Z") OR in OID
 * 2.5.4.5 (serialNumber). Try each.
 */
function extractNif(attrs: forge.pki.CertificateField[]): string | null {
  // 1. OID 2.5.4.5 — most reliable on FNMT-RCM PJ certs
  const sn = attrs.find(a => a.type === '2.5.4.5');
  if (typeof sn?.value === 'string') {
    const m = sn.value.replace(/^IDCES-/i, '').match(/[A-Z0-9]{8,9}[A-Z0-9]/);
    if (m) return m[0];
  }
  // 2. CN parsing fallback
  const cn = attrs.find(a => a.shortName === 'CN');
  if (typeof cn?.value === 'string') {
    const m = cn.value.match(/\b([A-Z]?\d{7,8}[A-Z]|[A-Z]\d{7}[A-Z0-9])\b/i);
    if (m) return m[1].toUpperCase();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Storage — secrets in integration_credentials, metadata in config
// ---------------------------------------------------------------------------

const HOLDED_INTEGRATION_ID = 'holded';

/**
 * Validate, persist, and return the cert metadata. The caller (server.ts)
 * is responsible for telling the user about the result.
 *
 * Fails (throws) on any of:
 *   - Not valid PKCS#12 / wrong passphrase
 *   - Cert is already expired
 *   - Cert has no private key (i.e. it's a `.cer` exported instead of a `.p12`)
 */
export async function saveHoldedCert(
  tenantId:   string,
  pfxBase64:  string,
  passphrase: string,
): Promise<CertMetadata> {
  const parsed = parsePfxCert(pfxBase64, passphrase);
  if (parsed.isExpired)     throw new Error(`Certificate already expired (validTo=${parsed.validTo}).`);
  if (!parsed.hasPrivateKey) throw new Error(`Bundle has no private key — re-export the cert as PKCS#12 (.p12 / .pfx) including the private key.`);

  // Merge cert secrets into the existing credentials record (preserves
  // apiKey if it was already saved).
  const existing = (await loadCredentials(tenantId, HOLDED_INTEGRATION_ID)) ?? {};
  await saveCredentials(tenantId, HOLDED_INTEGRATION_ID, {
    ...existing,
    pfxBase64,
    passphrase,
  });

  // Stash non-secret metadata in connected_integrations.config.cert so the
  // dashboard can show "Cert: <CN>, valid until <date>" without touching
  // the encrypted store on every render.
  const metadata: CertMetadata = {
    subject:         parsed.subject,
    subjectNif:      parsed.subjectNif,
    issuer:          parsed.issuer,
    serialNumber:    parsed.serialNumber,
    validFrom:       parsed.validFrom,
    validTo:         parsed.validTo,
    daysUntilExpiry: parsed.daysUntilExpiry,
    isExpired:       parsed.isExpired,
    hasPrivateKey:   parsed.hasPrivateKey,
  };
  const db = await getTenantDb(tenantId);
  await db.collection('connected_integrations').updateOne(
    { integrationId: HOLDED_INTEGRATION_ID },
    { $set: { 'config.cert': metadata, updatedAt: new Date() } },
    { upsert: false },
  );
  return metadata;
}

/**
 * Load the decrypted cert + passphrase, ready for use as env vars on the
 * mcp-holded stdio spawn. Returns null if no cert has been uploaded yet.
 */
export async function loadHoldedCert(
  tenantId: string,
): Promise<{ pfxBase64: string; passphrase: string; metadata: CertMetadata } | null> {
  const creds = await loadCredentials(tenantId, HOLDED_INTEGRATION_ID);
  if (!creds?.pfxBase64 || !creds?.passphrase) return null;

  const db = await getTenantDb(tenantId);
  const integ = await db.collection('connected_integrations').findOne(
    { integrationId: HOLDED_INTEGRATION_ID },
    { projection: { 'config.cert': 1 } },
  );
  const metadata = (integ?.config as any)?.cert as CertMetadata | undefined;
  if (!metadata) {
    // Defensive — recompute on the fly if metadata went missing somehow.
    const parsed = parsePfxCert(creds.pfxBase64, creds.passphrase);
    return {
      pfxBase64:  creds.pfxBase64,
      passphrase: creds.passphrase,
      metadata: {
        subject:         parsed.subject,
        subjectNif:      parsed.subjectNif,
        issuer:          parsed.issuer,
        serialNumber:    parsed.serialNumber,
        validFrom:       parsed.validFrom,
        validTo:         parsed.validTo,
        daysUntilExpiry: parsed.daysUntilExpiry,
        isExpired:       parsed.isExpired,
        hasPrivateKey:   parsed.hasPrivateKey,
      },
    };
  }
  return { pfxBase64: creds.pfxBase64, passphrase: creds.passphrase, metadata };
}

/**
 * Remove the cert from storage. Leaves the API key intact (so Holded stays
 * connected for non-cert operations). Use deleteCredentials for full reset.
 */
export async function clearHoldedCert(tenantId: string): Promise<void> {
  const creds = await loadCredentials(tenantId, HOLDED_INTEGRATION_ID);
  if (creds) {
    const { pfxBase64, passphrase, ...rest } = creds;
    void pfxBase64; void passphrase;
    if (Object.keys(rest).length === 0) {
      await deleteCredentials(tenantId, HOLDED_INTEGRATION_ID);
    } else {
      await saveCredentials(tenantId, HOLDED_INTEGRATION_ID, rest);
    }
  }
  const db = await getTenantDb(tenantId);
  await db.collection('connected_integrations').updateOne(
    { integrationId: HOLDED_INTEGRATION_ID },
    { $unset: { 'config.cert': '' }, $set: { updatedAt: new Date() } },
  );
}
