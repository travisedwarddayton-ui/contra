/**
 * Vision-driven UI navigation primitive.
 *
 * Captures a Playwright page screenshot and asks Claude vision to
 * locate a UI target by description ("a link to API settings",
 * "the create-new-key button"). Returns a structured navigation hint
 * so the caller can click it via Playwright.
 *
 * Travis 2026-05-12: Glop publishes no documented self-service API
 * panel, so we cannot pre-write selectors. The agent must SEE the page
 * the way a human would and decide where to click. If the navigation
 * path dead-ends (no API panel exists in MiGlop), the same primitive
 * is used to read dashboard data directly — vision becomes the ingest
 * path of last resort.
 *
 * Why a forced tool call instead of plain text + JSON-parse: a tool
 * call gives us a typed contract the model cannot easily violate. The
 * model MUST emit { found, label, ... } via the tool input — no risk
 * of markdown prefixes or stray prose breaking JSON.parse.
 *
 * Cost: each screenshot is ~1500-3000 tokens depending on resolution.
 * Calls to this primitive are gated to navigation moments — not every
 * frame, not every keystroke.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { Page } from 'playwright-core';

/** What the caller is looking for on the current page. */
export interface VisionTarget {
  /**
   * Plain-English description of the UI element to locate. The model
   * gets this verbatim — be specific. Good: "the link or menu item
   * that opens the API key / integrations settings panel". Bad:
   * "the API thing".
   */
  description: string;
  /**
   * Optional extra context for the model — what page it's looking at,
   * what came before, what NOT to click. Threaded into the prompt.
   */
  context?: string;
}

/**
 * Structured navigation hint returned from the vision pass.
 *
 * The model emits this via a forced tool call (tool_choice: any +
 * single tool definition). Click-by-coordinate is the universal
 * fallback because the model can always see *where* something is even
 * when CSS selectors are obfuscated or generated.
 */
export interface VisionResult {
  /** True if the target was clearly visible on the page. */
  found: boolean;
  /**
   * Visible text of the target, if found ("Configuración", "API Keys",
   * "Crear nuevo"). Lets the caller log + verify before clicking.
   */
  label?: string;
  /**
   * Click target. ALWAYS in CSS-pixel coordinates of the page (matches
   * what Playwright's `page.mouse.click(x, y)` expects). Center of the
   * visible element — the model picks the safe interior, not an edge.
   */
  click?: { x: number; y: number };
  /**
   * Optional CSS selector the model THINKS would also work. Treat as a
   * hint, not a guarantee — coordinates are more reliable. Use it only
   * to disambiguate when multiple elements match.
   */
  selectorHint?: string;
  /**
   * One-sentence justification ("the 'Configuración' link in the
   * top-right header"). Logged + surfaced on failure so we can debug
   * misclicks.
   */
  reasoning: string;
}

const VISION_MODEL = 'claude-opus-4-7';
// Travis's "claude-api" skill: default to opus-4-7 + adaptive thinking
// for anything non-trivial. UI navigation is exactly that — the model
// has to read a screenshot, decide what action moves the workflow
// forward, and pick the right pixel. Opus 4.7 reads visual hierarchy
// dramatically better than Sonnet on Spanish-language SaaS UIs.

const VISION_SYSTEM = `You are a vision-driven UI navigation assistant. You are shown a screenshot of a web application and asked to locate a specific UI target so the caller can click it via Playwright.

Hard rules:
  • Coordinates must be in CSS pixels of the page, NOT scaled device pixels. The screenshot you see has the same coordinate space as page.mouse.click(x, y).
  • Pick the CENTER of the target element — never an edge, never near padding.
  • If the target is NOT visible, set found=false and explain in reasoning. Do NOT guess coordinates of something off-screen.
  • If MULTIPLE plausible targets exist, prefer the one in primary navigation (sidebar / top nav) over the one in a content area. Explain the choice in reasoning.
  • The label field must be the visible text of the target verbatim — Spanish or English, whichever appears.
  • Coordinates within the visible viewport ONLY. If the target is scrolled off, set found=false (the caller will scroll and retry).`;

/**
 * Run a vision pass on the current page.
 *
 * Caller is responsible for waiting until the page is settled (no in-
 * flight navigations) before calling. This primitive does no waiting
 * itself — it captures one screenshot and asks one question.
 */
export async function scanPage(page: Page, target: VisionTarget): Promise<VisionResult> {
  const screenshot = await page.screenshot({ type: 'png', fullPage: false });
  const screenshotB64 = screenshot.toString('base64');

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY env var required for vision navigation');
  const client = new Anthropic({ apiKey });

  const userPrompt =
    `Locate this on the current page: ${target.description}` +
    (target.context ? `\n\nContext: ${target.context}` : '') +
    '\n\nReport via the report_target tool — found=true with coordinates if visible, found=false otherwise.';

  // Forced tool call. tool_choice:any + a single tool definition means
  // the model HAS to emit a report_target call — it cannot answer in
  // prose. This is the structured-output trick that doesn't need the
  // newer output_config.format API.
  const resp = await client.messages.create({
    model:       VISION_MODEL,
    max_tokens:  1024,
    system:      VISION_SYSTEM,
    tool_choice: { type: 'tool', name: 'report_target' },
    tools: [{
      name: 'report_target',
      description: 'Report whether the requested UI target was located on the screenshot, with click coordinates if so.',
      input_schema: {
        type: 'object',
        properties: {
          found:        { type: 'boolean', description: 'True iff the target is clearly visible on screen.' },
          label:        { type: 'string',  description: 'Visible text of the target, verbatim (Spanish or English).' },
          x:            { type: 'number',  description: 'CSS-pixel x of the center of the target. Required when found=true.' },
          y:            { type: 'number',  description: 'CSS-pixel y of the center of the target. Required when found=true.' },
          selectorHint: { type: 'string',  description: 'Optional CSS selector guess — only set if you are confident it disambiguates.' },
          reasoning:    { type: 'string',  description: 'One-sentence justification of the chosen target or, when found=false, why not.' },
        },
        required: ['found', 'reasoning'],
      },
    }],
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshotB64 } },
        { type: 'text',  text: userPrompt },
      ],
    }],
  });

  const toolBlock = resp.content.find((b) => b.type === 'tool_use');
  if (!toolBlock || toolBlock.type !== 'tool_use') {
    throw new Error(`vision: model did not call report_target (stop_reason=${resp.stop_reason})`);
  }
  const input = toolBlock.input as {
    found: boolean;
    label?: string;
    x?: number;
    y?: number;
    selectorHint?: string;
    reasoning: string;
  };

  if (!input.found) {
    return { found: false, reasoning: input.reasoning };
  }
  if (typeof input.x !== 'number' || typeof input.y !== 'number') {
    throw new Error(`vision: found=true but coordinates missing (${input.reasoning})`);
  }
  return {
    found:        true,
    label:        input.label,
    click:        { x: input.x, y: input.y },
    selectorHint: input.selectorHint,
    reasoning:    input.reasoning,
  };
}

/**
 * Click a VisionResult.click coordinate on the page. Thin wrapper so
 * the caller can express "scanned the page, here's the hint, now act
 * on it" as two clear steps.
 */
export async function clickVisionTarget(page: Page, r: VisionResult): Promise<void> {
  if (!r.found || !r.click) throw new Error(`clickVisionTarget: not clickable — ${r.reasoning}`);
  await page.mouse.click(r.click.x, r.click.y);
}

/**
 * Read structured text from a region of the screen — used for credential
 * extraction once the agent has navigated to the API panel. Returns the
 * raw text the model sees in the requested region.
 */
export async function readRegion(page: Page, prompt: string): Promise<string> {
  const screenshot = await page.screenshot({ type: 'png', fullPage: false });
  const screenshotB64 = screenshot.toString('base64');
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY env var required');
  const client = new Anthropic({ apiKey });
  const resp = await client.messages.create({
    model:       VISION_MODEL,
    max_tokens:  1024,
    system:      'You are extracting text shown in a web-app screenshot. Reply with ONLY the requested text — no surrounding prose, no quotes, no markdown. If the requested text is not visible, reply with the literal string "NOT_VISIBLE".',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshotB64 } },
        { type: 'text',  text: prompt },
      ],
    }],
  });
  const textBlock = resp.content.find((b) => b.type === 'text');
  if (!textBlock || textBlock.type !== 'text') return 'NOT_VISIBLE';
  return textBlock.text.trim();
}
