#!/usr/bin/env node
/**
 * Anthropic → OpenAI proxy — lets Contra's Anthropic-SDK agent loop run on the
 * local qwen3-30b (vLLM, OpenAI-compatible) with NO cloud key.
 *
 * Implements POST /v1/messages (Anthropic Messages API). Translates the request
 * to OpenAI /v1/chat/completions, calls the local model NON-streaming, then
 * re-emits the result as Anthropic SSE events (or JSON). Handles tools
 * (tool_use / tool_result ↔ tool_calls / role:tool).
 *
 *   PROXY_PORT          (default 8200)
 *   OPENAI_BASE_URL     (default http://127.0.0.1:8000/v1)
 *   OPENAI_MODEL        (default qwen3-30b)
 *
 * Point Contra at it:  ANTHROPIC_BASE_URL=http://127.0.0.1:8200
 */

import http from 'node:http';

const PORT = Number(process.env.PROXY_PORT ?? 8200);
const OPENAI_BASE = process.env.OPENAI_BASE_URL ?? 'http://127.0.0.1:8000/v1';
const MODEL = process.env.OPENAI_MODEL ?? 'qwen3-30b';

const readBody = (req) => new Promise((resolve) => {
  let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => resolve(d));
});

function asString(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  return '';
}

// Anthropic messages[] → OpenAI messages[]
function toOpenAIMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: 'system', content: typeof system === 'string' ? system : asString(system) });
  for (const m of messages) {
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue; }
    const blocks = Array.isArray(m.content) ? m.content : [];
    const toolResults = blocks.filter((b) => b.type === 'tool_result');
    const toolUses = blocks.filter((b) => b.type === 'tool_use');
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (m.role === 'assistant' && toolUses.length) {
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolUses.map((t) => ({
          id: t.id, type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
        })),
      });
    } else if (toolResults.length) {
      for (const tr of toolResults) {
        out.push({
          role: 'tool', tool_call_id: tr.tool_use_id,
          content: typeof tr.content === 'string' ? tr.content : asString(tr.content),
        });
      }
      if (text) out.push({ role: m.role, content: text });
    } else {
      out.push({ role: m.role, content: text });
    }
  }
  return out;
}

const toOpenAITools = (tools) => (tools ?? []).map((t) => ({
  type: 'function',
  function: { name: t.name, description: t.description ?? '', parameters: t.input_schema ?? { type: 'object' } },
}));

// qwen3-Coder emits tool calls as XML (<function=name><parameter=key>val</parameter>)
// which the vLLM `hermes` parser does NOT recognise — so they arrive as plain
// content. Parse them here into proper tool_calls so every agent's tools work.
function parseInlineToolCalls(content) {
  if (!content || !content.includes('<function=')) return { text: content, toolCalls: [] };
  const toolCalls = [];
  const fnRe = /<function=([^>\s]+)>([\s\S]*?)<\/function>/g;
  let m;
  while ((m = fnRe.exec(content)) !== null) {
    const name = m[1].trim();
    const args = {};
    const paramRe = /<parameter=([^>\s]+)>([\s\S]*?)<\/parameter>/g;
    let p;
    while ((p = paramRe.exec(m[2])) !== null) {
      const key = p[1].trim();
      let val = p[2].trim();
      try { val = JSON.parse(val); } catch { /* keep string */ }
      args[key] = val;
    }
    toolCalls.push({
      id: `toolu_${Math.random().toString(36).slice(2)}`, type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  const text = content
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(fnRe, '')
    .replace(/<\/?tool_call>/g, '')
    .trim();
  return { text, toolCalls };
}

// OpenAI choice.message → Anthropic content blocks + stop_reason
function toAnthropicContent(msg) {
  // Recover XML-format tool calls the hermes parser missed.
  if ((!msg.tool_calls || msg.tool_calls.length === 0) && typeof msg.content === 'string') {
    const parsed = parseInlineToolCalls(msg.content);
    if (parsed.toolCalls.length) { msg = { ...msg, content: parsed.text, tool_calls: parsed.toolCalls }; }
  }
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const tc of msg.tool_calls ?? []) {
    let input = {};
    try { input = JSON.parse(tc.function.arguments || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: tc.id || `toolu_${Math.random().toString(36).slice(2)}`, name: tc.function.name, input });
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });
  const stop_reason = (msg.tool_calls && msg.tool_calls.length) ? 'tool_use' : 'end_turn';
  return { content, stop_reason };
}

function sse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function handleMessages(req, res) {
  const body = JSON.parse((await readBody(req)) || '{}');
  const openaiReq = {
    model: MODEL,
    messages: toOpenAIMessages(body.system, body.messages ?? []),
    max_tokens: body.max_tokens ?? 1024,
    temperature: body.temperature ?? 0.2,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  };
  const tools = toOpenAITools(body.tools);
  if (tools.length) openaiReq.tools = tools;

  let oa;
  try {
    const r = await fetch(`${OPENAI_BASE}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(openaiReq),
    });
    oa = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(oa).slice(0, 300));
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(e?.message ?? e) } }));
  }

  const choice = oa.choices?.[0]?.message ?? { content: '' };
  const { content, stop_reason } = toAnthropicContent(choice);
  const usage = {
    input_tokens: oa.usage?.prompt_tokens ?? 0,
    output_tokens: oa.usage?.completion_tokens ?? 0,
  };
  const msgId = `msg_${Math.random().toString(36).slice(2)}`;

  if (!body.stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      id: msgId, type: 'message', role: 'assistant', model: body.model ?? MODEL,
      content, stop_reason, stop_sequence: null, usage,
    }));
  }

  // Emit the Anthropic SSE event sequence from the buffered result.
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  sse(res, 'message_start', { type: 'message_start', message: {
    id: msgId, type: 'message', role: 'assistant', model: body.model ?? MODEL,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 0 },
  }});
  content.forEach((block, i) => {
    if (block.type === 'text') {
      sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: block.text } });
    } else {
      sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index: i });
  });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.includes('/v1/messages')) return handleMessages(req, res);
  if (req.method === 'GET' && req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => console.log(`[anthropic-proxy] :${PORT} → ${OPENAI_BASE} (${MODEL})`));
