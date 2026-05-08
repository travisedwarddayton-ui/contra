/**
 * Per-tenant browser cookie persistence for the agentic-login remote browser.
 *
 * Background: each remote-browser session is a fresh Chromium, so Google's
 * "Choose an account" picker (and any other "remember this device" cookies)
 * starts empty every time. The user has to re-sign-in to every Google
 * account on every Connect, which is a bad UX and not how a real browser
 * behaves.
 *
 * Fix: after each session, dump the BrowserContext's cookie jar to disk
 * under the same tenant volume that holds `mcporter.json`
 * (`/var/contra/tenants/<id>/browser-state.json`). On the next session,
 * load those cookies back into the default context before navigating to
 * the provider's login URL. Google sees its session cookies and the
 * account picker populates with every account the user has ever used in
 * any agentic-login window for this tenant.
 *
 * Scope: cookies only. We do not currently persist localStorage /
 * IndexedDB — Google's session lives in cookies, and Holded itself
 * doesn't need state to render the login page. If a future provider
 * needs richer storage we can add `originStorage` to the file format.
 *
 * Sensitivity: this file contains live session cookies. It's protected
 * by the same fs perms as mcporter.json (0o700 dir, 0o600 file) and lives
 * inside the tenant_data volume that's already restricted. We deliberately
 * match the mcporter.json precedent rather than encrypting — encryption
 * here would only protect against host-level attackers, who already have
 * mcporter access.
 */

import { access, readFile, writeFile, rename, constants as fsConstants } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext } from 'playwright-core';
import type { TenantId } from '../types/branded.js';
import { ensureTenantDir, tenantDir } from '../agents/mcp.js';

interface PersistedBrowserState {
  /** ISO timestamp — handy for debugging stale jars. */
  savedAt: string;
  /** Serialized Playwright cookies (BrowserContext.cookies() shape). */
  cookies: any[];
}

function browserStatePath(tenantId: TenantId): string {
  return path.join(tenantDir(tenantId), 'browser-state.json');
}

/**
 * Read the persisted cookies for this tenant. Returns null when the file
 * doesn't exist (first run) so the caller can skip the addCookies call.
 */
export async function loadTenantBrowserCookies(tenantId: TenantId): Promise<any[] | null> {
  const file = browserStatePath(tenantId);
  try {
    await access(file, fsConstants.R_OK);
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as PersistedBrowserState;
    return Array.isArray(parsed.cookies) ? parsed.cookies : null;
  } catch {
    return null;
  }
}

/**
 * Hydrate the BrowserContext with the tenant's saved cookies. No-op if
 * nothing's persisted yet. Best-effort: bad cookies log a warning rather
 * than failing the whole session.
 */
export async function rehydrateTenantBrowser(
  tenantId: TenantId,
  context: BrowserContext,
): Promise<{ injected: number }> {
  const cookies = await loadTenantBrowserCookies(tenantId);
  if (!cookies || cookies.length === 0) return { injected: 0 };
  try {
    await context.addCookies(cookies);
    return { injected: cookies.length };
  } catch (err: any) {
    console.warn(`[browser-state] tenant=${tenantId} addCookies failed: ${err?.message ?? err}`);
    return { injected: 0 };
  }
}

/**
 * Domains whose cookies are SAFE and USEFUL to persist across sessions.
 *
 * The original goal of cookie persistence is to populate "Sign in with
 * Google" pickers on third-party providers (Holded, Stripe, …). Google's
 * sign-in cookies are the only ones that achieve that goal — and any
 * other provider's session cookies (e.g. app.holded.com) cause
 * surprising side effects: rehydrating a stale Holded session can drop
 * the user into the middle of an onboarding wizard or "create an
 * account" flow on the next connect.
 *
 * So we whitelist Google domains and drop everything else. If we ever
 * need persistence for another auth surface (Microsoft, Apple ID), add
 * the domain here explicitly — never widen the filter.
 */
const PERSIST_COOKIE_DOMAINS = [
  'google.com',
  '.google.com',
  'accounts.google.com',
  '.accounts.google.com',
  'googleapis.com',
  '.googleapis.com',
];

function shouldPersistCookie(c: { domain?: string }): boolean {
  const d = (c.domain || '').toLowerCase().replace(/^\./, '');
  return PERSIST_COOKIE_DOMAINS.some((allowed) => {
    const a = allowed.toLowerCase().replace(/^\./, '');
    return d === a || d.endsWith('.' + a);
  });
}

/**
 * Snapshot the BrowserContext's current cookies and write them atomically.
 * Called on session teardown (success OR cancel). Only Google-domain
 * cookies are persisted — everything else (including the provider the
 * user just connected to) is dropped, so a stale provider session can't
 * carry over and confuse the next connect.
 */
export async function persistTenantBrowser(
  tenantId: TenantId,
  context: BrowserContext,
): Promise<{ saved: number; skipped: number }> {
  let cookies: any[] = [];
  try { cookies = await context.cookies(); }
  catch (err: any) {
    console.warn(`[browser-state] tenant=${tenantId} cookies() failed: ${err?.message ?? err}`);
    return { saved: 0, skipped: 0 };
  }

  const total = cookies.length;
  const filtered = cookies.filter(shouldPersistCookie);
  const skipped = total - filtered.length;
  if (filtered.length === 0) return { saved: 0, skipped };

  await ensureTenantDir(tenantId);
  const finalPath = browserStatePath(tenantId);
  const tmpPath   = `${finalPath}.tmp`;
  const payload: PersistedBrowserState = { savedAt: new Date().toISOString(), cookies: filtered };
  await writeFile(tmpPath, JSON.stringify(payload), { mode: 0o600 });
  await rename(tmpPath, finalPath);
  return { saved: filtered.length, skipped };
}
