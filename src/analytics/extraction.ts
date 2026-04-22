/**
 * Task extraction — emails & calendar events → CanonicalTask rows.
 *
 * This is the hardest part of the 7-day optimizer. Extraction accuracy
 * gates user trust; target ≥ 85% on real tenant data.
 *
 * Design:
 *   - One LLM call per source record, cached by (sourceId, bodyHash).
 *   - Strict JSON output, schema-validated before we trust a single field.
 *   - Below-threshold confidence → persist task but exclude from ranking.
 *   - The extractor is pluggable (Anthropic/OpenAI/local) via the Extractor
 *     interface so we can A/B models against a labelled corpus.
 */

import type { CanonicalEmail } from '../core/canonical/email.js';
import type { TaskPriority } from '../core/canonical/task.js';

// ---------------------------------------------------------------------------
// Extraction output shape — what the LLM must produce
// ---------------------------------------------------------------------------

export interface ExtractedTask {
  title:            string;              // imperative verb phrase
  description:      string;              // 1–2 sentences
  deadline?:        string | null;       // ISO datetime if explicit / inferable
  explicitPriority?: TaskPriority | null;
  urgencyMarkers?:  string[];            // verbatim quotes
  assignedTo:       'self' | string;     // email address or 'self'
  delegatedFrom?:   string | null;       // sender email if task is delegated TO us
}

export interface ExtractionResult {
  sourceId:               string;
  tasks:                  ExtractedTask[];
  /** Free-text hints at calendar events this source references; post-processor resolves to eventIds. */
  referencedEventSignals: Array<{ hint: string; confidence: number }>;
  mentionedPeople:        string[];      // email addresses
  confidence:             number;        // 0..1 overall
}

// ---------------------------------------------------------------------------
// Prompt — opinionated to maximise precision on "is this actionable?"
// ---------------------------------------------------------------------------

export const TASK_EXTRACTION_SYSTEM = `You extract actionable tasks from the email below.

Output STRICT JSON matching this schema — no prose, no code fences, no trailing commentary:

{
  "tasks": [
    {
      "title": "imperative verb phrase (e.g. \\"Reply to Luis re: flour delivery\\")",
      "description": "1-2 sentences of concrete context",
      "deadline": "ISO datetime (use the email's receivedAt as anchor for relative phrases) or null",
      "explicitPriority": "high | normal | low | null",
      "urgencyMarkers": ["verbatim phrases from the email such as \\"ASAP\\", \\"EOD\\", \\"urgente\\""],
      "assignedTo": "self | <email address if clearly delegated elsewhere>",
      "delegatedFrom": "<sender email if the task was delegated TO us> or null"
    }
  ],
  "referencedEventSignals": [
    {"hint": "quote of the text suggesting a meeting/event", "confidence": 0.0}
  ],
  "mentionedPeople": ["email@domain"],
  "confidence": 0.0
}

RULES (follow exactly):
- Only extract a task if the recipient is EXPECTED TO ACT. Informational emails, newsletters, and automated notifications → empty tasks array.
- "Let me know when X" / "Can you send me Y" / "Confirm receipt" → task.
- "FYI" / "Heads up" / "Just so you know" with no follow-up expected → no task.
- deadline: convert phrases like "tomorrow morning" relative to the anchor date. "EOD" = 18:00 in tenant's timezone. If no deadline is stated or clearly implied, return null — do NOT invent one.
- urgencyMarkers: quote verbatim, do not paraphrase. Include Spanish/multi-lingual markers.
- Prefer empty tasks with confidence 0.9 over speculative tasks with confidence 0.3.
- confidence reflects YOUR certainty the extraction is correct, not the email's importance.`;

export function buildEmailExtractionPrompt(email: CanonicalEmail): string {
  return [
    `Anchor date (email receivedAt): ${email.receivedAt instanceof Date ? email.receivedAt.toISOString() : email.receivedAt}`,
    `From: ${email.fromName ?? ''} <${email.fromAddress}>`,
    `To: ${email.toAddresses.join(', ')}`,
    `Subject: ${email.subject}`,
    `---`,
    email.bodyText.slice(0, 6000),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Pluggable extractor interface
// ---------------------------------------------------------------------------

export interface Extractor {
  /** Extract tasks from a single email. Must return strict ExtractionResult. */
  extractFromEmail(email: CanonicalEmail): Promise<ExtractionResult>;
  /** Future: extractFromCalendarEvent(event). */
}

/**
 * Anthropic-backed extractor — thin wrapper; the real implementation lives
 * in the agent loop's LLM client to reuse streaming + retry + caching.
 * This signature exists so callers don't import from @anthropic-ai/sdk.
 */
export interface ExtractorConfig {
  model:         string;                  // e.g. 'claude-haiku-4-5' — cheap, fast
  temperature?:  number;                  // default 0.0 (determinism matters here)
  cache?:        ExtractionCache;
}

export interface ExtractionCache {
  get(key: string): Promise<ExtractionResult | null>;
  set(key: string, value: ExtractionResult): Promise<void>;
}

/** Cache key — include a prompt-version tag so prompt tweaks invalidate. */
export function cacheKey(email: CanonicalEmail, promptVersion = 'v1'): string {
  return `extract:${promptVersion}:${email.messageId}`;
}

// ---------------------------------------------------------------------------
// Schema validator — refuse malformed LLM output before it poisons downstream
// ---------------------------------------------------------------------------

export function validateExtractionResult(raw: unknown): ExtractionResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  if (!Array.isArray(r.tasks)) return null;
  if (typeof r.confidence !== 'number') return null;

  const tasks: ExtractedTask[] = [];
  for (const t of r.tasks) {
    if (!t || typeof t !== 'object') return null;
    const tt = t as Record<string, unknown>;
    if (typeof tt.title !== 'string' || !tt.title.trim()) continue;
    if (typeof tt.description !== 'string') continue;
    if (typeof tt.assignedTo !== 'string') continue;
    tasks.push({
      title:            tt.title.trim(),
      description:      tt.description.trim(),
      deadline:         typeof tt.deadline === 'string' ? tt.deadline : null,
      explicitPriority: (tt.explicitPriority as TaskPriority | undefined) ?? null,
      urgencyMarkers:   Array.isArray(tt.urgencyMarkers) ? tt.urgencyMarkers.filter(x => typeof x === 'string') as string[] : [],
      assignedTo:       tt.assignedTo,
      delegatedFrom:    typeof tt.delegatedFrom === 'string' ? tt.delegatedFrom : null,
    });
  }

  return {
    sourceId:               typeof r.sourceId === 'string' ? r.sourceId : '',
    tasks,
    referencedEventSignals: Array.isArray(r.referencedEventSignals)
      ? (r.referencedEventSignals as Array<{ hint: string; confidence: number }>)
          .filter(s => typeof s?.hint === 'string' && typeof s?.confidence === 'number')
      : [],
    mentionedPeople:        Array.isArray(r.mentionedPeople) ? (r.mentionedPeople as unknown[]).filter(x => typeof x === 'string') as string[] : [],
    confidence:             Math.max(0, Math.min(1, r.confidence)),
  };
}
