/**
 * Spain Autónomo — deterministic alerts, localized to the browser language.
 *
 * The Spain Autónomo "page" is a DASHBOARD OF ALERTS, computed server-side from
 * real per-tenant data (certificate validity now; AEAT/DEHU pending items as
 * those land). Deterministic + per-tenant — never the LLM's guess.
 *
 * Strings are localized via a small i18n table keyed by `lang` (resolved from
 * the browser's Accept-Language / navigator.language). English is the default;
 * add a language by adding one entry to STRINGS.
 */

import { getSpainCertStatus } from './cert-storage.js';
import type { CertMetadata } from '../holded/cert-storage.js';

export type Severity = 'critical' | 'warning' | 'info' | 'ok';
export type Lang = 'en' | 'es';

export interface SpainAlert {
  id: string;
  severity: Severity;
  icon: string;
  title: string;
  detail: string;
  action?: { label: string; kind: 'upload-cert' | 'chat'; prompt?: string };
}

export interface SpainAlertsView {
  connected: boolean;
  lang: Lang;
  cert: CertMetadata | null;
  alerts: SpainAlert[];
}

/** Resolve a BCP-47 string ("es-ES", "en-GB", "fr") to a supported Lang. */
export function pickLang(raw?: string): Lang {
  const first = (raw ?? '').split(',')[0].trim().toLowerCase();
  if (first.startsWith('es')) return 'es';
  return 'en';
}

const STRINGS = {
  en: {
    fmtLocale: 'en-GB',
    renewBtn: 'How to renew', uploadBtn: 'Upload certificate',
    renewPrompt: 'How do I renew my FNMT digital certificate?',
    missingT: 'No digital certificate',
    missingD: 'Upload your FNMT-RCM (.p12) certificate so the agents can act with AEAT, DEHU and Verifactu.',
    expiredT: 'Certificate expired',
    expiredD: (d: string) => `It expired on ${d}. Renew it at the FNMT to keep operating with the tax agency (AEAT).`,
    expiringT: (n: number) => `Your certificate expires in ${n} days`,
    expiringD: (d: string) => `Valid until ${d}. Renew it as soon as possible so you don't lose access to AEAT.`,
    soonD: (d: string) => `Valid until ${d}. Plan the renewal ahead of time.`,
    okT: (n: number) => `Certificate valid — ${n} days remaining`,
    okD: (d: string) => `Valid until ${d}.`,
    noKeyT: 'Certificate without private key',
    noKeyD: 'The uploaded .p12 has no private key — it cannot sign before AEAT. Re-export it including the key.',
    idT: (nif: string) => `Holder: NIF ${nif}`,
    idD: (issuer: string) => `Issuer: ${issuer}. Unlocks: AEAT filings (IRPF/IVA), DEHU notifications and Verifactu signing.`,
  },
  es: {
    fmtLocale: 'es-ES',
    renewBtn: 'Cómo renovar', uploadBtn: 'Subir certificado',
    renewPrompt: '¿Cómo renuevo mi certificado digital FNMT?',
    missingT: 'Sin certificado digital',
    missingD: 'Sube tu certificado FNMT-RCM (.p12) para que los agentes operen con AEAT, DEHU y Verifactu.',
    expiredT: 'Certificado caducado',
    expiredD: (d: string) => `Caducó el ${d}. Renuévalo en la FNMT para seguir operando con Hacienda.`,
    expiringT: (n: number) => `Tu certificado caduca en ${n} días`,
    expiringD: (d: string) => `Válido hasta el ${d}. Renuévalo cuanto antes para no perder acceso a AEAT.`,
    soonD: (d: string) => `Válido hasta el ${d}. Planifica la renovación con tiempo.`,
    okT: (n: number) => `Certificado válido — ${n} días restantes`,
    okD: (d: string) => `Válido hasta el ${d}.`,
    noKeyT: 'Certificado sin clave privada',
    noKeyD: 'El .p12 subido no incluye la clave privada — no podrá firmar ante AEAT. Vuelve a exportarlo con la clave.',
    idT: (nif: string) => `Titular: NIF ${nif}`,
    idD: (issuer: string) => `Emisor: ${issuer}. Desbloquea: modelos AEAT (IRPF/IVA), notificaciones DEHU y firma Verifactu.`,
  },
} as const;

export async function buildSpainAlerts(tenantId: string, langRaw?: string): Promise<SpainAlertsView> {
  const lang = pickLang(langRaw);
  const t = STRINGS[lang];
  const fmt = (iso: string) => { try { return new Date(iso).toLocaleDateString(t.fmtLocale); } catch { return iso; } };
  const cert = await getSpainCertStatus(tenantId);
  const alerts: SpainAlert[] = [];

  if (!cert) {
    alerts.push({
      id: 'cert-missing', severity: 'critical', icon: '🔴', title: t.missingT, detail: t.missingD,
      action: { label: t.uploadBtn, kind: 'upload-cert' },
    });
    return { connected: false, lang, cert: null, alerts };
  }

  const d = cert.daysUntilExpiry;
  const renewAction = { label: t.renewBtn, kind: 'chat' as const, prompt: t.renewPrompt };
  if (cert.isExpired) {
    alerts.push({ id: 'cert-expired', severity: 'critical', icon: '🔴', title: t.expiredT, detail: t.expiredD(fmt(cert.validTo)), action: renewAction });
  } else if (d <= 30) {
    alerts.push({ id: 'cert-expiring', severity: 'critical', icon: '🔴', title: t.expiringT(d), detail: t.expiringD(fmt(cert.validTo)), action: renewAction });
  } else if (d <= 90) {
    alerts.push({ id: 'cert-expiring-soon', severity: 'warning', icon: '🟠', title: t.expiringT(d), detail: t.soonD(fmt(cert.validTo)) });
  } else {
    alerts.push({ id: 'cert-ok', severity: 'ok', icon: '🟢', title: t.okT(d), detail: t.okD(fmt(cert.validTo)) });
  }

  if (!cert.hasPrivateKey) {
    alerts.push({ id: 'cert-no-key', severity: 'warning', icon: '🟠', title: t.noKeyT, detail: t.noKeyD });
  }

  alerts.push({ id: 'cert-identity', severity: 'info', icon: '🪪', title: t.idT(cert.subjectNif ?? '—'), detail: t.idD(cert.issuer) });

  return { connected: true, lang, cert, alerts };
}
