// Diagnostic: open the Holded API drawer in the user's CDP-attached
// Brave and dump everything needed to write a deterministic selector
// for the "+ New Api Key" button — xpath, id, classes, aria attrs,
// and the frame URL it's inside (Holded uses iframed settings).
//
// Run from host: `node scripts/inspect-holded-api.mjs`
// Browser must already be running via scripts/launch-browser-cdp.sh.

import { chromium } from 'playwright-core';

const CDP = 'http://127.0.0.1:9222';
const browser = await chromium.connectOverCDP(CDP);
try {
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  try {
    // Same URL the LangGraph uses. Holded redirects /api to the
    // setup overlay if onboarding isn't done — the modal still mounts
    // under it though, and the drawer (a separate slide-in panel) is
    // what holds the keys table. We try a few URLs.
    await page.goto('https://app.holded.com/account/setup#settings:/api', {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(2_000); // let the drawer mount lazily

    const finalUrl = page.url();
    console.log('finalUrl:', finalUrl);
    console.log('frame count:', page.frames().length);

    // Search every frame for the New Api Key button — Holded mounts
    // settings inside an iframe in some versions, main DOM in others.
    for (const frame of page.frames()) {
      let hit;
      try {
        hit = await frame.evaluate(() => {
          const candidates = Array.from(document.querySelectorAll('button, [role=button], a'));
          const wanted = (globalThis.WANT_TEXT || 'new api key').toLowerCase();
          const target = candidates.find(el => {
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            return t.includes(wanted);
          });
          if (!target) return null;

          // Compute a stable xpath for this element.
          function xpathOf(el) {
            if (el.id) return `//*[@id="${el.id}"]`;
            const parts = [];
            let cur = el;
            while (cur && cur.nodeType === 1 && cur.tagName !== 'HTML') {
              const sib = Array.from(cur.parentNode.children).filter(c => c.tagName === cur.tagName);
              const idx = sib.indexOf(cur) + 1;
              parts.unshift(`${cur.tagName.toLowerCase()}[${idx}]`);
              cur = cur.parentNode;
            }
            return '/' + parts.join('/');
          }

          return {
            text:    (target.textContent || '').replace(/\s+/g, ' ').trim(),
            tag:     target.tagName.toLowerCase(),
            id:      target.id || null,
            classes: target.className || null,
            ariaLabel:  target.getAttribute('aria-label'),
            dataAttrs:  Object.fromEntries(
              Array.from(target.attributes)
                .filter(a => a.name.startsWith('data-'))
                .map(a => [a.name, a.value]),
            ),
            xpath:   xpathOf(target),
            outerHtml: target.outerHTML.slice(0, 400),
          };
        });
      } catch { /* cross-origin frame */ }

      if (hit) {
        console.log('---- FOUND in frame:', frame.url() || '(main)');
        console.log(JSON.stringify(hit, null, 2));
        break;
      }
    }
  } finally {
    await page.close();
  }
} finally {
  await browser.close();
}
