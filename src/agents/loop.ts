import Anthropic from '@anthropic-ai/sdk';
import type { AgentConfig, Tool } from '../core/types.js';
import { executeTool } from './tools.js';
import { parseMcpToolName } from './mcp-tools.js';
import { callToolForTenant } from '../core/agents/mcp.js';
import type { TenantId } from '../core/types/branded.js';

// When ANTHROPIC_BASE_URL is set (the local anthropic→openai proxy), the agent
// loop runs on the local qwen3-30b with no cloud key.
const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY || 'local',
  baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
});
/** Floor on tool turns when an agent template forgot to set maxTurns
 *  or set something pathological. Per-agent maxTurns from the template
 *  takes precedence — OCEAN uses 16, CFO dashboard agents will need more. */
const DEFAULT_TOOL_TURNS = 8;

// ---------------------------------------------------------------------------
// Friendly progress messages shown to the user while tools run
// ---------------------------------------------------------------------------

/**
 * The set of tool names whose successful invocation must trigger a
 * `calendar-changed` SSE event so the UI's calendar grid re-fetches.
 *
 * Direct-write tools (create / update / delete one event at a time)
 * plus the planner-driven bulk tools added 2026-05-15:
 *
 *   • plan_week                  — under CALENDAR_LANGGRAPH=true this
 *                                  may apply the plan inline
 *                                  (outcome=applied) and the grid
 *                                  must re-fetch.
 *   • approve_week_plan          — resumes a paused graph; the
 *                                  resumed run writes to Google Calendar.
 *   • reconcile_week             — direct-apply path used by the
 *                                  legacy chat prompt on "yes".
 *   • purge_self_authored_events — bulk delete used by the rebuild flow.
 *
 * Adding a new tool that mutates Google Calendar? Add it here. The
 * contract test in tests/email-ingest-pipeline.test.mjs sister suite
 * (tests/calendar-plan-graph.test.mjs would be a fit too) should pin
 * the set so additions don't silently regress.
 */
const CALENDAR_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'create_calendar_event',
  'update_calendar_event',
  'plan_week',
  'approve_week_plan',
  'reconcile_week',
  'purge_self_authored_events',
]);

const TOOL_MESSAGES: Record<string, string> = {
  get_recent_emails:       'Fetching recent emails...',
  search_emails:           'Searching emails...',
  get_email_stats:         'Checking inbox stats...',
  get_emails_from:         'Looking up emails...',
  get_email_body:          'Reading email...',
  get_sales_summary:       'Pulling sales data...',
  get_top_items:           'Checking top items...',
  search_orders:           'Searching orders...',
  get_recent_transactions: 'Loading transactions...',
  get_account_balances:    'Checking account balances...',
};

// ---------------------------------------------------------------------------
// Streaming agent loop — fires SSE-style events via onEvent callback
// ---------------------------------------------------------------------------

export type StreamEvent =
  | { type: 'tool_progress'; message: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'card'; card: Record<string, any> }
  // Side-effect notification — the calendar agent just wrote/updated a
  // Google Calendar event. The calendar panel listens for this and
  // re-fetches its grid so the user sees the new event appear in real
  // time. Travis 2026-05-12: "the agent shall update the actual
  // calendar widget! not just respond with dates via chat".
  | { type: 'calendar-changed'; tool: string }
  | { type: 'done'; full_text: string }
  | { type: 'error'; message: string };

export async function runAgentStream(
  agentConfig: AgentConfig,
  tools: Tool[],
  userMessage: string,
  history: Array<{ role: string; content: string }>,
  tenantId: string,
  personId: string | undefined,
  onEvent: (event: StreamEvent) => void,
): Promise<void> {
  const messages: Anthropic.MessageParam[] = [
    ...history.map((h) => ({ role: h.role as 'user' | 'assistant', content: h.content })),
    { role: 'user', content: userMessage },
  ];

  const anthropicTools: Anthropic.Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));

  let turnCount = 0;
  let fullText = '';
  const maxTurns = Math.max(1, agentConfig.maxTurns || DEFAULT_TOOL_TURNS);

  while (turnCount < maxTurns) {
    turnCount++;

    // Adaptive thinking — enabled on Opus 4.x AND Sonnet 4.6.
    //
    // Without thinking, Sonnet streams its reasoning as visible text
    // — "Now I have the data, let me compute..." followed by every
    // calculation. Travis caught this twice: the prompt's NEVER list
    // wasn't sufficient because the model didn't perceive its own
    // narration as forbidden. Adaptive thinking moves that reasoning
    // into thinking blocks the chat UI filters out, so the user sees
    // only the final synthesis + chart cards.
    //
    // The earlier hang was a TIMEOUT, not adaptive thinking per se.
    // Sonnet + 30k tokens of tool results + adaptive thinking
    // genuinely needs 60-150s on turn 2 to produce visible output.
    // The fix was to (a) raise the per-turn timeout to 180s and
    // (b) emit a "Thinking…" progress event when block_start fires.
    //
    // Sampling constraint: when thinking is on, temperature must be 1
    // or omitted. We drop the configured temperature for any
    // thinking-enabled turn.
    const model = agentConfig.model || 'claude-sonnet-4-6';
    const isOpus     = model.startsWith('claude-opus-');
    const isSonnet46 = model === 'claude-sonnet-4-6';
    const thinkingOn = isOpus || isSonnet46;

    // Per-turn budget. Raised 90→180s after we observed Sonnet 4.6 +
    // adaptive thinking legitimately taking 60-150s on 30k-token tool
    // result payloads (Holded list_invoices + list_purchases + list_
    // contacts on a real account). The UI's "Thinking…" indicator
    // bridges the gap so the user sees life instead of a frozen chat.
    const STREAM_TURN_TIMEOUT_MS = 180_000;
    const abort = new AbortController();
    const timeoutHandle = setTimeout(() => abort.abort(), STREAM_TURN_TIMEOUT_MS);

    // API-level coercion, gated to the FIRST USER MESSAGE only.
    //
    // Holded's `forceToolOnTurn: 2` was designed for the auto-brief
    // path where the user wants a fresh dashboard. Without the
    // first-message gate, the same coercion fired on every follow-up
    // ("why did April billings drop?") and Haiku, forced to call a
    // tool, kept re-emitting the same chart cards instead of
    // intelligently answering the question (Travis caught this).
    //
    // The gate: only force tool use when there's no prior conversation
    // history. After the first exchange, all turns use the default
    // `tool_choice: auto` so the model can answer specific questions
    // with prose and 0–1 supporting charts.
    //
    // Additional API constraint: Anthropic rejects when both
    // `thinking: adaptive` AND `tool_choice: any` are sent in the same
    // request — "Thinking may not be enabled when tool_choice forces
    // tool use". So if thinking is on, we drop the coercion. This
    // catches cases where a stale `forceToolOnTurn` field lingered in
    // a Mongo row after a template change to a thinking-enabled model.
    const isFirstMessage = history.length === 0;
    const forceToolThisTurn =
      !thinkingOn &&
      isFirstMessage &&
      agentConfig.forceToolOnTurn != null &&
      agentConfig.forceToolOnTurn === turnCount &&
      anthropicTools.length > 0;

    const turnStartedAt = Date.now();
    const stream = anthropic.messages.stream({
      model,
      max_tokens: thinkingOn ? 8192 : 4096,
      ...(thinkingOn
        ? { thinking: { type: 'adaptive' as const } }
        : { temperature: agentConfig.temperature }),
      ...(forceToolThisTurn ? { tool_choice: { type: 'any' as const } } : {}),
      system: agentConfig.systemPrompt,
      tools: anthropicTools.length > 0 ? anthropicTools : undefined,
      messages,
    }, { signal: abort.signal });

    // Diagnostic counters + text-deferral.
    //
    // EVIDENCE-DRIVEN FIX (2026-05-12): Logging revealed Sonnet 4.6
    // emits blocks in order [thinking, text, tool_use, tool_use, ...]
    // on turn 1. The `text` block is a short announce-intent line
    // ("Let me pull everything from Holded in parallel right now.")
    // that the prompt's NEVER-list can't suppress — Sonnet's trained
    // habit is too strong. Adaptive thinking already moves the real
    // reasoning out of view, but the announce-intent text streams
    // visibly.
    //
    // Structural fix: buffer text deltas instead of streaming them.
    // After finalMessage:
    //   - stop_reason='end_turn' (final answer turn) → flush buffer
    //     as a single text_delta to the client
    //   - stop_reason='tool_use'  (still gathering data)  → DROP buffer
    //     entirely; that text was announce-intent, not user-facing.
    //
    // Trade-off: we lose token-by-token streaming feel on the final
    // answer (text appears at once at end of stream). Sonnet+thinking
    // turns are 5-30s anyway; the streaming feel was already
    // marginal. Cleanliness of output >> streaming illusion.
    let thinkingProgressEmitted = false;
    let textBlockCount     = 0;
    let thinkingBlockCount = 0;
    let toolUseBlockCount  = 0;
    const blockOrder: string[] = [];
    let turnTextBuffer = '';

    for await (const event of stream) {
      if (event.type === 'content_block_start') {
        const kind = (event.content_block as { type: string }).type;
        blockOrder.push(kind);
        if (kind === 'thinking') thinkingBlockCount++;
        else if (kind === 'text') textBlockCount++;
        else if (kind === 'tool_use') toolUseBlockCount++;
        if (kind === 'thinking' && !thinkingProgressEmitted) {
          onEvent({ type: 'tool_progress', message: 'Thinking…' });
          thinkingProgressEmitted = true;
        }
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        // BUFFER, don't stream — we'll decide whether to show the user
        // once we know stop_reason. See block comment above.
        turnTextBuffer += event.delta.text;
      }
    }

    const finalMsg = await stream.finalMessage();
    clearTimeout(timeoutHandle);
    const usage = (finalMsg as { usage?: any }).usage;
    const isAnswerTurn = finalMsg.stop_reason === 'end_turn' || finalMsg.stop_reason === 'max_tokens';
    if (isAnswerTurn && turnTextBuffer.length > 0) {
      // Final answer turn: flush the buffered text to the client now.
      onEvent({ type: 'text_delta', delta: turnTextBuffer });
      fullText += turnTextBuffer;
    }
    // else: tool_use turn — drop the buffer (was announce-intent).
    console.log(
      `[loop] ${agentConfig.agentId}:${tenantId} turn ${turnCount} done in ${Date.now() - turnStartedAt}ms ` +
      `stop=${finalMsg.stop_reason} ` +
      `blocks=[${blockOrder.join(',')}] ` +
      `counts={thinking:${thinkingBlockCount},text:${textBlockCount},tool_use:${toolUseBlockCount}} ` +
      `textBufferLen=${turnTextBuffer.length} ${isAnswerTurn ? 'flushed' : 'dropped'} ` +
      `usage=${JSON.stringify(usage ?? {})} ` +
      `thinkingOn=${thinkingOn} model=${model}`,
    );

    if (finalMsg.stop_reason === 'end_turn' || finalMsg.stop_reason === 'max_tokens') {
      onEvent({ type: 'done', full_text: fullText });
      return;
    }

    // Collect tool_use blocks
    const toolBlocks = finalMsg.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    if (toolBlocks.length === 0) {
      onEvent({ type: 'done', full_text: fullText });
      return;
    }

    // Opus 4.7 with adaptive thinking + `display: 'omitted'` (the
    // default) returns `thinking` content blocks whose `thinking` text
    // field is empty. Echoing those blocks back on the NEXT turn fails
    // Anthropic API validation with:
    //   "messages.N.content.0.thinking: each thinking block must
    //    contain thinking"
    // The model doesn't need its prior thinking blocks to continue
    // reasoning across a tool-use loop (each turn re-reasons from
    // scratch); we strip them on the way back. Text + tool_use blocks
    // are preserved unchanged. If we ever switch to display:'summarized'
    // (so thinking blocks have real content + signatures), the strip
    // becomes a no-op because those blocks ARE valid to echo back.
    // SDK types omit 'thinking' from the content-block union (the
    // adaptive-thinking blocks are newer than the typings). Cast
    // through to filter them out at runtime; safe because we're only
    // checking the type discriminator.
    const sanitizedContent = finalMsg.content.filter(
      (b) => (b as { type: string }).type !== 'thinking',
    );
    messages.push({ role: 'assistant', content: sanitizedContent });

    // Fire progress events immediately, then execute in parallel.
    // For the presentation tool `chart` we ALSO emit a `card` event up
    // to the client — that's the actual rendered card in chat. The
    // tool-result the agent sees is just a small ack; the visual is
    // here. Doing the emit synchronously (before parallel execute)
    // ensures cards render in the order the agent declared them even
    // if data tools running alongside finish first.
    toolBlocks.forEach((block) => {
      onEvent({
        type: 'tool_progress',
        message: TOOL_MESSAGES[block.name] ?? 'Working...',
      });
      if (block.name === 'chart' && block.input && typeof block.input === 'object') {
        onEvent({ type: 'card', card: block.input as Record<string, any> });
      }
    });

    const toolResults = await Promise.all(
      toolBlocks.map(async (block) => {
        console.log(`[tool-use] ${agentConfig.agentId}:${tenantId} → ${block.name}`);
        // Names of the form `<server>__<tool>` are auto-discovered MCP
        // tools (see agents/mcp-tools.ts). Route them through the
        // tenant's mcporter runtime; otherwise fall through to the
        // hand-coded executeTool path.
        const mcp = parseMcpToolName(block.name);
        let result: unknown;
        let didError = false;
        try {
          if (mcp) {
            const raw = await callToolForTenant(
              tenantId as TenantId,
              mcp.server,
              mcp.tool,
              block.input as Record<string, unknown>,
            );
            result = unwrapMcpResult(raw);
          } else {
            result = await executeTool(
              block.name,
              block.input as Record<string, any>,
              tenantId,
              personId,
            );
          }
        } catch (err: any) {
          didError = true;
          // Surface tool errors to the LLM as text — it can recover or
          // explain the limitation rather than crashing the turn.
          result = { error: err?.message ?? String(err) };
        }

        // Side-effect notifications. When a tool MUTATES state the user
        // is looking at, emit a stream event so the UI can re-fetch
        // immediately instead of waiting for the agent's prose to land.
        //
        // Travis 2026-05-12: "the agent shall update the actual calendar
        // widget! not just respond with dates via chat" — without this
        // emit the calendar grid kept showing 0 events after the agent
        // wrote a real event to Google Calendar.
        //
        // Travis 2026-05-15: the original emit list missed the planner-
        // driven mutations (plan_week / approve_week_plan / reconcile_week
        // / purge_self_authored_events). Those tools delete and create
        // many events in one call, but the grid stayed stale until the
        // next manual refresh. Widening the set so every tool that
        // touches Google Calendar triggers the UI to re-fetch.
        if (!didError && CALENDAR_MUTATING_TOOLS.has(block.name)) {
          onEvent({ type: 'calendar-changed', tool: block.name });
        }

        return {
          type: 'tool_result' as const,
          tool_use_id: block.id,
          content: typeof result === 'string' ? result : JSON.stringify(result),
        };
      }),
    );

    messages.push({ role: 'user', content: toolResults });
  }

  onEvent({ type: 'done', full_text: fullText });
}

/**
 * MCP tool results come wrapped as { content: [{ type: 'text', text: '<json>' }] }.
 * Pull the inner JSON / text out so the LLM sees clean data, not the wrapper.
 */
function unwrapMcpResult(raw: any): unknown {
  if (raw && Array.isArray(raw.content)) {
    const parts: unknown[] = [];
    for (const part of raw.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try { parts.push(JSON.parse(part.text)); }
        catch { parts.push(part.text); }
      }
    }
    if (parts.length === 1) return parts[0];
    if (parts.length > 1)   return parts;
  }
  return raw;
}
