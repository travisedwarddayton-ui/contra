import Anthropic from '@anthropic-ai/sdk';
import type { AgentConfig, Tool } from '../core/types.js';
import { executeTool } from './tools.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MAX_TOOL_TURNS = 8;

// ---------------------------------------------------------------------------
// Friendly progress messages shown to the user while tools run
// ---------------------------------------------------------------------------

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

  while (turnCount < MAX_TOOL_TURNS) {
    turnCount++;

    // Stream this turn — text deltas arrive in real time
    const stream = anthropic.messages.stream({
      model: agentConfig.model || 'claude-sonnet-4-6',
      max_tokens: 4096,
      temperature: agentConfig.temperature,
      system: agentConfig.systemPrompt,
      tools: anthropicTools.length > 0 ? anthropicTools : undefined,
      messages,
    });

    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        onEvent({ type: 'text_delta', delta: event.delta.text });
        fullText += event.delta.text;
      }
    }

    const finalMsg = await stream.finalMessage();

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

    messages.push({ role: 'assistant', content: finalMsg.content });

    // Fire progress events immediately, then execute in parallel
    toolBlocks.forEach((block) => {
      onEvent({
        type: 'tool_progress',
        message: TOOL_MESSAGES[block.name] ?? 'Working...',
      });
    });

    const toolResults = await Promise.all(
      toolBlocks.map(async (block) => {
        console.log(`[tool-use] ${agentConfig.agentId}:${tenantId} → ${block.name}`);
        const result = await executeTool(
          block.name,
          block.input as Record<string, any>,
          tenantId,
          personId,
        );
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
