/**
 * Registry of agentic-login extractors — one per non-OAuth provider.
 *
 * Modules are registered at server boot via registerExtractor(). The
 * remote-browser dispatcher (src/server/remote-browser.ts) looks up by
 * integrationId and runs the right module. The wizard (public/app.js)
 * inspects the catalog's agenticLogin flag to decide whether to open the
 * popup vs use a direct OAuth/apikey path.
 *
 * Adding a provider:
 *   1. Implement AgenticLoginExtractor in src/core/agentic-login/<id>.ts
 *   2. registerExtractor(<extractor>) in src/server.ts (boot)
 *   3. Mark the catalog entry with agenticLogin: true in src/integrations/registry.ts
 */

import type { AgenticLoginExtractor } from './types.js';

const _registry = new Map<string, AgenticLoginExtractor>();

export function registerExtractor(e: AgenticLoginExtractor): void {
  if (_registry.has(e.id)) {
    console.warn(`[agentic-login] re-registering extractor for '${e.id}'`);
  }
  _registry.set(e.id, e);
}

export function getExtractor(id: string): AgenticLoginExtractor | null {
  return _registry.get(id) ?? null;
}

export function listExtractorIds(): string[] {
  return Array.from(_registry.keys()).sort();
}

export type { AgenticLoginExtractor, ExtractorContext } from './types.js';
