import 'dotenv/config';
import { runAeatDownload } from '../src/agents/aeat/download/graph.js';
const TID = '2a62245e-f829-4556-b50b-63fbede3fe26';
console.log('AEAT FULL CAPTURE START');
const r: any = await runAeatDownload({ tenantId: TID } as any);
console.log('attempts:', (r.attempts||[]).length);
for (const a of (r.attempts||[])) {
  // find the extracted data wherever it lives
  const cand = a.extraction?.data ?? a.parsed?.data ?? a.parsed?.extracted ?? a.data ?? a.parsed;
  console.log(`\n### ${a.endpointId} (ok=${a.ok})`);
  console.log('   summary:', String(a.summary||'').slice(0,80));
  console.log('   keys:', Object.keys(a||{}).join(','));
  console.log('   DATA:', JSON.stringify(cand).slice(0,400));
}
console.log('\nAEAT FULL CAPTURE DONE');
process.exit(0);
