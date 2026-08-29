import 'dotenv/config';
import { runDehuLogin } from '../src/agents/dehu/login/graph.js';
import { runSegSocialLogin } from '../src/agents/segsocial/login/graph.js';
import { runDgtLogin } from '../src/agents/dgt/login/graph.js';
import { runExtranjeriaLogin } from '../src/agents/extranjeria/login/graph.js';
import { runAjuntamentLogin } from '../src/agents/ajuntament/login/graph.js';
const TID = '2a62245e-f829-4556-b50b-63fbede3fe26';
const runs: [string, (i:any)=>Promise<any>][] = [
  ['dehu', runDehuLogin], ['segsocial', runSegSocialLogin], ['dgt', runDgtLogin],
  ['extranjeria', runExtranjeriaLogin], ['ajuntament', runAjuntamentLogin],
];
console.log('CAPTURE-ALL-2 START');
for (const [name, fn] of runs) {
  try {
    const r: any = await fn({ tenantId: TID });
    const pages = r.pages || [];
    const ca = pages.some((p:any)=>p.certAccepted);
    console.log(`\n### ${name}: authenticated=${r.authenticated} certAccepted=${ca} pages=${pages.length}`);
    for (const p of pages.slice(0,5)) console.log(`   [${p.status}] cert=${p.certAccepted} ${String(p.finalUrl||p.url).slice(0,68)} ${p.error?'ERR:'+String(p.error).slice(0,50):''}`);
    const text = pages.map((p:any)=>p.text||'').join(' ');
    console.log('   identity in page:', /Z2565215F|DAYTON/i.test(text), '| sample:', text.replace(/\s+/g,' ').slice(0,140));
  } catch (e:any) { console.log(`### ${name}: THREW ${e?.message?.slice(0,150)}`); }
}
console.log('\nCAPTURE-ALL-2 DONE');
process.exit(0);
