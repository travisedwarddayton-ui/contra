/**
 * Gmail view — thin HTTP surface over the gmail-agent ingestion graph.
 *
 *   GET  /gmail                          — UI
 *   POST /api/integrations/gmail/sync    — fire the ingestion graph (connect+ingest)
 *   GET  /api/integrations/gmail/status  — connection status
 *   GET  /api/integrations/gmail/emails  — read persisted canonical emails (Mongo)
 *
 * Routes contain NO business logic: ingestion lives in the LangGraph
 * (agents/gmail/ingestion-graph.ts); the view only invokes it and reads the
 * canonical store. user_id = tenantId (per-tenant isolation).
 */

import type { Express } from 'express';
import { tenantIdFromSession, type TenantId } from '../core/types/branded.js';
import { requireAuthApi } from '../core/middleware.js';
import { getTenantDb } from '../core/db/mongo.js';
import { invokeGmailIngestion } from '../agents/gmail/ingestion-graph.js';
import { connectionStatus } from '../agents/gmail/composio.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Contra · Gmail</title>
<style>
 body{margin:0;font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#0f1115;color:#e6e9ef}
 .wrap{max-width:760px;margin:0 auto;padding:28px}
 h1{font-size:20px;display:flex;gap:10px;align-items:center}
 .dot{width:9px;height:9px;border-radius:50%;background:#8b93a1} .dot.on{background:#4ade80}
 button{padding:11px 18px;border:0;border-radius:10px;font-weight:700;cursor:pointer;font-size:14px}
 .primary{background:#4285F4;color:#fff} .ghost{background:#1a1d24;color:#e6e9ef;border:1px solid #2b2f3a}
 .row{display:flex;gap:10px;align-items:center;margin:16px 0}
 .status{color:#8b93a1;font-size:13px}
 .mail{border:1px solid #262a33;border-radius:10px;padding:12px 14px;margin-top:10px;background:#13161c}
 .mail .s{font-weight:600}.mail .m{color:#8b93a1;font-size:12px;margin:2px 0}.mail .p{color:#cdd3dd;font-size:13px}
 .think{color:#8b93a1;font-style:italic}
</style></head><body><div class="wrap">
<h1><span class="dot" id="dot"></span> Gmail</h1>
<p class="status">One-click Google sign-in via Composio. Sync fires the ingestion LangGraph (fetch → dedup → embed → persist).</p>
<div class="row">
  <button class="primary" id="sync">Connect &amp; Sync</button>
  <button class="ghost" id="show">Show emails</button>
  <span class="status" id="msg">checking…</span>
</div>
<div id="list"></div>
<script>
const $=s=>document.querySelector(s);
function esc(s){return (s||'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));}
async function refresh(){
  const r=await fetch('/api/integrations/gmail/status',{credentials:'include'});
  if(r.status===401){$('#msg').textContent='not logged in — open /dev/login first';return;}
  const d=await r.json(); $('#msg').textContent=d.connected?'connected ✓':('status: '+d.status); $('#dot').className='dot'+(d.connected?' on':'');
}
$('#sync').onclick=async()=>{
  $('#msg').textContent='running ingestion graph…';
  const r=await fetch('/api/integrations/gmail/sync',{method:'POST',credentials:'include'});
  if(r.status===401){$('#msg').textContent='not logged in — open /dev/login first';return;}
  const d=await r.json();
  if(d.needsConnect){ window.open(d.connectUrl,'_blank'); $('#msg').textContent='sign in with Google in the new tab, then click "Connect & Sync" again'; }
  else if(d.ok){ $('#msg').textContent='ingested '+d.persisted+' new email(s) (fetched '+d.fetched+', embedded '+d.embedded+')'; show(); }
  else $('#msg').textContent='failed: '+(d.failureReason||'unknown');
  refresh();
};
async function show(){
  $('#list').innerHTML='<p class="think">loading…</p>';
  const r=await fetch('/api/integrations/gmail/emails',{credentials:'include'});
  if(r.status===401){$('#list').innerHTML='<p class="think">not logged in</p>';return;}
  const d=await r.json(); const e=d.emails||[];
  $('#list').innerHTML=e.length?e.map(m=>'<div class="mail"><div class="s">'+esc(m.subject)+'</div><div class="m">'+esc(m.from)+' · '+esc(m.date)+'</div><div class="p">'+esc(m.preview)+'</div></div>').join(''):'<p class="think">no emails persisted yet — click Connect & Sync</p>';
}
$('#show').onclick=show;
refresh();
</script></div></body></html>`;

export function attachGmailViewRoutes(app: Express): void {
  app.get('/gmail', (_req, res) => res.type('html').send(PAGE));

  app.post('/api/integrations/gmail/sync', requireAuthApi, async (req, res) => {
    try {
      const tenantId = tenantIdFromSession(req) as TenantId;
      const result = await invokeGmailIngestion(tenantId, { maxResults: 25 });
      res.json(result);
    } catch (e: any) { res.status(500).json({ ok: false, failureReason: String(e?.message ?? e) }); }
  });

  app.get('/api/integrations/gmail/status', requireAuthApi, async (req, res) => {
    try {
      const tenantId = String(tenantIdFromSession(req));
      res.json(await connectionStatus(tenantId));
    } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
  });

  app.get('/api/integrations/gmail/emails', requireAuthApi, async (req, res) => {
    try {
      const tenantId = tenantIdFromSession(req) as TenantId;
      const db = await getTenantDb(tenantId);
      const rows = await db.collection('emails').find({}).sort({ receivedAt: -1 }).limit(20).toArray();
      res.json({
        emails: rows.map((m: any) => ({
          subject: m.subject ?? '(no subject)',
          from: m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress,
          date: m.receivedAt ? new Date(m.receivedAt).toISOString().slice(0, 10) : '',
          preview: String(m.bodyText ?? '').replace(/\s+/g, ' ').slice(0, 160),
        })),
      });
    } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
  });
}
