/**
 * spain-tax view — HTTP surface for the Holded → Spain-autónomo optimisation.
 *
 * When a tenant has selected Holded as their system of record, the front-end
 * calls these to run the write-off maximisation over the spain-tax database:
 *
 *   POST /api/agents/spain-tax/optimise   — map Holded txns → :TaxpayerFact,
 *                                           ingest, run optimise, return plan
 *   GET  /api/agents/spain-tax/status     — backend liveness
 */

import type { Express } from 'express';
import { tenantIdFromSession, type TenantId } from '../core/types/branded.js';
import { requireAuthApi } from '../core/middleware.js';
import { runSpainTaxOptimisation } from '../agents/spain-tax/graph.js';
import { health, SPAIN_TAX_BASE_URL } from '../agents/spain-tax/client.js';
import { enrichLevers } from '../core/spain/corpus-levers.js';

export function attachSpainTaxViewRoutes(app: Express): void {
  app.get('/api/agents/spain-tax/status', requireAuthApi, async (_req, res) => {
    const up = await health();
    return res.json({ backend: SPAIN_TAX_BASE_URL, up });
  });

  app.post('/api/agents/spain-tax/optimise', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    const periodYear = req.body?.periodYear ? Number(req.body.periodYear) : undefined;
    const ccaa = req.body?.ccaa ? String(req.body.ccaa) : undefined;

    try {
      const result = await runSpainTaxOptimisation({ tenantId, periodYear, ccaa });
      if (!result.ok) {
        // No Holded data yet, or backend down — actionable 409 for the UI.
        const code = /unreachable/.test(result.failureReason) ? 503 : 409;
        return res.status(code).json({
          error: 'spain_tax_optimise_failed',
          reason: result.failureReason,
        });
      }
      // Enrich each ranked lever with its name + legal description from the corpus.
      const ranked: any[] = (result.plan as any)?.ranked ?? [];
      if (ranked.length) {
        const details = await enrichLevers(ranked.map((l) => l.lever_id));
        for (const l of ranked) {
          const d = details[l.lever_id];
          if (d) { l.name = d.name ?? l.name; l.description = d.description ?? l.description; l.risk = l.risk ?? d.risk; }
        }
      }
      return res.json({
        factsIngested: result.factsIngested,
        plan: result.plan,
      });
    } catch (err: any) {
      console.warn(`[api/agents/spain-tax/optimise] ${err?.message ?? err}`);
      return res.status(500).json({ error: 'internal', message: String(err?.message ?? err) });
    }
  });
}
