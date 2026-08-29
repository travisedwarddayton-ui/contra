/**
 * Spain Autónomo — cert upload + finalize routes.
 *
 *   POST /api/integrations/spain_autonomo/cert         — upload/rotate the .p12
 *   GET  /api/integrations/spain_autonomo/cert/status  — cert metadata (NIF, validity)
 *
 * The cert is stored per-tenant in Valkey (encrypted) by core/spain/cert-storage.
 * On a valid upload we mark the integration connected and (re)provision agents,
 * which surfaces the single 'Spain Autónomo' agent and hands the cert to every
 * agent in that tenant via loadSpainCert(tenantId).
 */

import type { Express } from 'express';
import { tenantIdFromSession } from '../core/types/branded.js';
import { requireAuthApi } from '../core/middleware.js';
import { saveSpainCert, getSpainCertStatus, saveSpainProfileInput, loadSpainProfileInput } from '../core/spain/cert-storage.js';
import { buildSpainAlerts } from '../core/spain/alerts.js';
import { buildPersonalTaxGraph } from '../agents/sede/ontology/graph.js';
import { getTaxStatus } from '../agents/sede/queries/tax-status/graph.js';
import { buildUserProfile } from '../agents/sede/queries/profile/graph.js';
import { buildAeatProfile } from '../agents/sede/queries/aeat-profile/graph.js';
import { buildExpatAdminProfile } from '../agents/sede/queries/admin-profile/graph.js';
import { personsCol } from '../core/db/mongo.js';
import { connectIntegration } from '../integrations/registry.js';
import { addConnectedIntegration, getTenant } from '../core/tenant.js';
import { provisionAgents } from '../agents/provisioner.js';

export function attachSpainAutonomoRoutes(app: Express): void {
  app.post('/api/integrations/spain_autonomo/cert', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    const body: any = req.body ?? {};
    const pfxBase64  = typeof body.pfxBase64  === 'string' ? body.pfxBase64.trim() : '';
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase       : '';
    if (!pfxBase64 || !passphrase) {
      return res.status(400).json({ error: 'pfxBase64 and passphrase are required' });
    }
    try {
      const cert = await saveSpainCert(tenantId, pfxBase64, passphrase);   // throws on bad p12/passphrase
      // Project cert identity onto the Person so the AEAT driver activates
      // (inventory.aeat = !!certIdentity) and the cert_identity projector fills.
      const persons = await personsCol();
      await persons.updateOne({ tenantId }, { $set: { certIdentity: {
        fullName: cert.subject, issuerCN: cert.issuer,
        notBefore: cert.validFrom ? new Date(cert.validFrom) : undefined,
        notAfter:  cert.validTo   ? new Date(cert.validTo)   : undefined,
        certSerial: cert.serialNumber,
      }, updatedAt: new Date() } });
      await connectIntegration(tenantId, 'spain_autonomo', {});
      await addConnectedIntegration(tenantId, 'spain_autonomo');
      const tenant = await getTenant(tenantId);
      if (tenant) await provisionAgents(tenant);
      // Kick off the per-tenant gov ontology ingest (idempotent, fire-and-forget).
      void buildPersonalTaxGraph(tenantId as any).catch((e) => console.warn(`[spain_autonomo] ingest: ${e?.message ?? e}`));
      return res.json({ status: 'connected', cert });
    } catch (err: any) {
      console.warn(`[spain_autonomo/cert] ${err?.message ?? err}`);
      return res.status(400).json({ error: err?.message || 'Invalid certificate or passphrase' });
    }
  });

  // Trust-tagged AEAT profile JSON (schemaVersion 1.0.0).
  app.get('/api/integrations/spain_autonomo/aeat-profile', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    try { res.json(await buildAeatProfile(tenantId as any)); }
    catch (err: any) { res.status(500).json({ error: String(err?.message ?? err) }); }
  });

  // Profile input — régimen / IAE epígrafe (AEAT gates these behind a signed
  // certificate trámite, so the taxpayer confirms them once; feeds the lever audit).
  app.post('/api/integrations/spain_autonomo/profile-input', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    const b: any = req.body ?? {};
    const input = {
      regimenIrpf: typeof b.regimenIrpf === 'string' ? b.regimenIrpf : undefined,
      regimenIva:  typeof b.regimenIva  === 'string' ? b.regimenIva  : undefined,
      iaeEpigrafe: typeof b.iaeEpigrafe === 'string' ? b.iaeEpigrafe : undefined,
      altaDate:    typeof b.altaDate    === 'string' ? b.altaDate    : undefined,
    };
    try { await saveSpainProfileInput(tenantId, input); res.json({ ok: true, input: await loadSpainProfileInput(tenantId) }); }
    catch (err: any) { res.status(500).json({ error: String(err?.message ?? err) }); }
  });
  app.get('/api/integrations/spain_autonomo/profile-input', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    res.json((await loadSpainProfileInput(tenantId)) ?? {});
  });

  // Unified Spanish Admin Profile — canonical cross-system model (6 systems).
  app.get('/api/integrations/spain_autonomo/admin-profile', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    try { res.json(await buildExpatAdminProfile(tenantId as any)); }
    catch (err: any) { res.status(500).json({ error: String(err?.message ?? err) }); }
  });

  app.get('/api/integrations/spain_autonomo/cert/status', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    try {
      res.json({ cert: await getSpainCertStatus(tenantId) });
    } catch (err: any) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  // Deterministic dashboard-of-alerts (cert validity now; AEAT/DEHU as they land).
  app.get('/api/integrations/spain_autonomo/alerts', requireAuthApi, async (req, res) => {
    const tenantId = String(tenantIdFromSession(req));
    const lang = (req.query.lang as string) || req.headers['accept-language'] || '';
    try {
      const alerts = await buildSpainAlerts(tenantId, lang);
      // READ the meaningful tax-status cards from the already-ingested graph
      // (fast). The slow ingest (AEAT download) runs on cert upload, not here.
      let graph: any = null;
      try {
        const status = await getTaxStatus(tenantId as any);
        graph = { summary: status.summary, cards: status.chartManifest, diagnostics: status.diagnostics };
      } catch (e: any) {
        graph = { error: String(e?.message ?? e) };
      }
      // Complete profile — 100% of the captured entities (buildUserProfile graph).
      let profile: any = null;
      try {
        const p = await buildUserProfile(tenantId as any);
        profile = { summary: p.summary, cards: p.chartManifest, diagnostics: p.diagnostics };
      } catch (e: any) {
        profile = { error: String(e?.message ?? e) };
      }
      // Trust-tagged AEAT profile (schemaVersion 1.0.0).
      let aeatProfile: any = null;
      try { aeatProfile = await buildAeatProfile(tenantId as any); }
      catch (e: any) { aeatProfile = { error: String(e?.message ?? e) }; }
      // Unified cross-system admin profile (the single-page primary-contact view).
      let adminProfile: any = null;
      try { adminProfile = await buildExpatAdminProfile(tenantId as any); }
      catch (e: any) { adminProfile = { error: String(e?.message ?? e) }; }
      res.json({ ...alerts, graph, profile, aeatProfile, adminProfile });
    } catch (err: any) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });
}
