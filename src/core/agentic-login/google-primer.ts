/**
 * Google account primer — special agentic-login extractor whose only job
 * is to populate the tenant's persisted cookie jar with Google session
 * cookies, so future Connect flows for any provider that supports
 * "Sign in with Google" (Holded, Stripe, Shopify, …) show the user's
 * account picker pre-populated rather than empty.
 *
 * Why this exists: Browserless Chromium starts with a clean cookie jar
 * every session. Even after browser-state.json persistence (see
 * src/core/browser-cloud/browser-state.ts), the *first* Connect ever
 * still shows an empty Google account picker because no agentic session
 * has yet signed into Google. The user has to sign in once during a real
 * Connect flow before the jar starts filling.
 *
 * The primer breaks that chicken-and-egg: open accounts.google.com in
 * the agentic browser, let the user sign into every account they want
 * available, close. Future Connects see the full account list.
 *
 * Implementation: mode='primer' tells the dispatcher to skip the
 * waitForLogin → extract → register pipeline entirely. The session just
 * sits there until the user clicks "Done" in the popup (which calls the
 * cancel endpoint → triggers teardown → persistTenantBrowser saves
 * cookies). All the heavy lifting is shared infrastructure; this module
 * is intentionally tiny.
 */

import type { AgenticLoginExtractor } from './types.js';

const STEALTH_INIT_SCRIPT = `
(() => {
  try { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true }); } catch {}
  try { if (!window.chrome) window.chrome = { runtime: {}, app: { isInstalled: false } }; } catch {}
  try {
    const fakePlugins = [
      { name: 'PDF Viewer',           filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chrome PDF Viewer',    filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chromium PDF Viewer',  filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    ];
    Object.defineProperty(Navigator.prototype, 'plugins',   { get: () => fakePlugins,                 configurable: true });
    Object.defineProperty(Navigator.prototype, 'mimeTypes', { get: () => [{ type: 'application/pdf' }], configurable: true });
  } catch {}
  try { Object.defineProperty(Navigator.prototype, 'languages', { get: () => ['en-US', 'en'], configurable: true }); } catch {}
})();
`.trim();

export const googlePrimerExtractor: AgenticLoginExtractor = {
  id:          'google-primer',
  name:        'Google',
  mode:        'primer',
  // Account chooser shows existing accounts + an "Add account" button —
  // exactly the surface the user needs. Falls back to the standard signin
  // flow if no accounts are signed in yet (which is the expected first
  // run case anyway).
  loginUrl:    'https://accounts.google.com/AccountChooser',
  contextInit: STEALTH_INIT_SCRIPT,
  // mode='primer' makes these unreachable, but the interface still
  // requires them.
  isLoggedIn: () => false,
  async extract() { return {}; },
  async register() { /* no-op — primer never registers anything */ },
};
