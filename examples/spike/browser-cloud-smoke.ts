/**
 * Phase 3f smoke — browser-cloud connect + Holded login page renders.
 *
 * Verifies the server-side glue:
 *   [A] Browserless container is reachable at BROWSERLESS_URL
 *   [B] browserlessProvider.create() returns a Playwright Browser whose
 *       contexts / pages we can drive
 *   [C] Page navigation works (go to https://example.com — fast, doesn't
 *       depend on Holded)
 *   [D] CDP screencast subscribes successfully (proves the streaming
 *       pipeline can be wired)
 *   [E] close() actually disposes
 *
 * Live optional ([F]):
 *   When CONTRA_HOLDED_LIVE is set, we open https://app.holded.com/login
 *   and assert the page loads (no real login attempt — that needs a user).
 *
 * Run (must run inside the docker-compose network OR with browserless
 * exposed on a host port):
 *   BROWSERLESS_URL=ws://localhost:3001 npx tsx examples/spike/browser-cloud-smoke.ts
 */

import 'dotenv/config';
import { setBrowserCloudProvider, getBrowserCloud } from '../../src/core/browser-cloud/index.js';
import { browserlessProvider } from '../../src/core/browser-cloud/browserless.js';

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  ❌ ${msg}`); failures += 1; }
  else        { console.log( `  ✅ ${msg}`); }
}

async function main(): Promise<void> {
  console.log('━━━ Phase 3f smoke — browser-cloud (Browserless) ━━━\n');
  setBrowserCloudProvider(browserlessProvider);

  const cloud = getBrowserCloud();

  console.log('[A] create() returns a usable Browser');
  let session;
  try {
    session = await cloud.create({ tenantId: 'smoke-tenant', integrationId: 'holded' });
  } catch (err: any) {
    console.error('Smoke crashed:', err?.message ?? err);
    console.error('Make sure the browserless service is reachable at BROWSERLESS_URL=' + (process.env.BROWSERLESS_URL ?? 'ws://browserless:3000'));
    process.exit(2);
  }
  assert(!!session.sessionId, 'session has an id');
  assert(!!session.browser,    'session.browser is present');
  assert(!!cloud.get(session.sessionId), 'get() finds the session right after create');
  console.log();

  console.log('[B] context + page work');
  const contexts = session.browser.contexts();
  const ctx = contexts[0] ?? await session.browser.newContext();
  const page = await ctx.newPage();
  assert(!!page, 'newPage() succeeds');
  console.log();

  console.log('[C] navigate to https://example.com');
  await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const title = await page.title();
  console.log(`    page title: ${title}`);
  assert(/example/i.test(title), 'page title looks like example.com');
  console.log();

  console.log('[D] CDP screencast subscribes');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Page.enable');
  let frameCount = 0;
  cdp.on('Page.screencastFrame', async (frame: any) => {
    frameCount += 1;
    await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 800, maxHeight: 600, everyNthFrame: 1 });
  // Trigger paints for a brief window.
  await page.mouse.move(100, 100);
  await page.evaluate(() => { document.body.style.background = '#abc'; });
  await new Promise(r => setTimeout(r, 1500));
  await cdp.send('Page.stopScreencast').catch(() => {});
  console.log(`    received ${frameCount} screencast frame(s)`);
  assert(frameCount > 0, 'received at least one screencast frame');
  console.log();

  console.log('[E] close() disposes');
  await cloud.close(session.sessionId);
  assert(cloud.get(session.sessionId) === null, 'session no longer in registry after close');
  console.log();

  if (process.env.CONTRA_HOLDED_LIVE) {
    console.log('[F] Holded login page loads');
    const live = await cloud.create({ tenantId: 'smoke-tenant', integrationId: 'holded' });
    const liveCtx = live.browser.contexts()[0] ?? await live.browser.newContext();
    const livePage = await liveCtx.newPage();
    await livePage.goto('https://app.holded.com/login', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const liveTitle = await livePage.title();
    console.log(`    Holded title: ${liveTitle}`);
    assert(/holded|login/i.test(liveTitle.toLowerCase()), 'Holded login page rendered (title looks right)');
    await cloud.close(live.sessionId);
  } else {
    console.log('[F] SKIPPED — set CONTRA_HOLDED_LIVE=1 to hit Holded\'s real login page.');
  }
  console.log();

  if (failures === 0) {
    console.log('━━━ ✅ ALL ASSERTIONS PASSED — Phase 3f browser-cloud verified ━━━');
    process.exit(0);
  } else {
    console.error(`━━━ ❌ ${failures} ASSERTION(S) FAILED ━━━`);
    process.exit(1);
  }
}

main().catch(err => { console.error('Smoke crashed:', err); process.exit(2); });
