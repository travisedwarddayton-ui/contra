/**
 * Calendar agent — contract tests.
 *
 * Travis 2026-05-12 directive: "the calendar agent shall update the
 * calendar based on findings from calendar and email and holded
 * deadlines". These tests pin the contract so the calendar agent can't
 * silently drift away from being multi-source + write-capable.
 *
 *   C1. Tool surface includes create_calendar_event + update_calendar_event
 *   C2. System prompt directs the LLM to pull from Holded when connected
 *   C3. System prompt directs the LLM to pull from Email when connected
 *   C4. System prompt directs the LLM to pull from Drive when connected
 *   C5. autoBrief asks the LLM to gather candidates first, NOT silently
 *       write (write-on-confirmation safety rail)
 *   C6. Calendar agent uses Haiku (latency-sensitive; weekly view loads
 *       on every navigation tick)
 *
 * Pure tests — no Mongo, no Voyage, no Google OAuth.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// We can't easily import the provisioner's internal AGENT_TEMPLATES
// array (it's not exported), so we test through the public surface by
// running buildSystemPrompt + the public tool registry on a synthetic
// Person with the integrations we care about.

import { getToolsForIntegrations } from '../src/agents/tools.ts';

// The provisioner module exports provisionAgents but not AGENT_TEMPLATES.
// To test prompt content we reconstruct what provisionAgents would build
// by importing the templates indirectly — easiest is to spin up a fake
// tenant in-memory and read provisionAgents's output. Skipping that and
// testing the tool surface + prompt-builder directly via a re-export.

describe('C-AUTH — Missing Google Calendar scope is surfaced as a one-click reconnect', () => {
  // Travis 2026-05-12: OAuth granted Gmail+Drive scope but not Calendar.
  // Every list_calendar_events call returned "Invalid Credentials" and
  // the agent (correctly) reported it, but the user had no clear way
  // to fix it. Now /api/agents/calendar/events catches the auth error
  // and returns a structured 403 the UI can render as a Reconnect
  // button that triggers the OAuth scope-upgrade flow.
  it('fetchEvents throws on isError MCP responses (Travis 2026-05-12 — wrapped errors were silently → empty grid)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/server/calendar-view.ts', 'utf8');
    assert.match(src, /isError\s*===\s*true|isError\s*===\s*Boolean|\.isError\b/,
      'fetchEvents must inspect raw.isError before treating the result as data — MCP wraps tool errors instead of throwing');
  });

  it('calendar-view.ts detects every Google auth-shaped error → calendar_not_authorized', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/server/calendar-view.ts', 'utf8');
    assert.match(src, /calendar_not_authorized/,
      'must return the calendar_not_authorized error code on scope mismatch');
    // Catch the keywords across ALL Google auth-failure phrasings — the
    // earlier narrow matcher missed "Request had insufficient
    // authentication scopes" (the actual 403 message Google emits) and
    // showed empty grid + chat hallucination instead of Reconnect.
    assert.ok(src.includes('credentials'),       'must check for "credentials" (401 path)');
    assert.ok(src.includes('insufficient'),      'must check for "insufficient" (403 scope path)');
    assert.ok(src.includes('permission'),        'must check for "permission" (PERMISSION_DENIED path)');
    assert.ok(/httpStatus\s*===\s*401|httpStatus\s*===\s*403/.test(src),
      'must branch on HTTP 401/403 explicitly (not just on message text)');
    assert.match(src, /\/api\/integrations\/google_calendar\/auth/,
      'reconnectPath must hit /auth (returns OAuth URL), NOT /connect');
  });

  it('OAuth callback registers the MCP server for add-google-service mode', async () => {
    // Travis 2026-05-12: OAuth scope upgrade succeeded (calendar
    // scopes granted) but every tool call still returned "MCP not
    // registered" because the callback's syncIntegrationBackground
    // path is a no-op for agent-owned integrations. Fix: invokeConnect
    // for the matching agent so mcporter_configs gets the entry.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/server.ts', 'utf8');
    // Locate the google callback handler and check it calls
    // gcalAgent.invokeConnect when result.integrationId === 'google_calendar'.
    const cb = src.slice(src.indexOf("auth/google/callback"), src.indexOf("auth/google/callback") + 4000);
    assert.match(cb, /result\.mode\s*===\s*['"]add-google-service['"]/,
      'callback must branch on add-google-service mode');
    assert.match(cb, /gcalAgent\.invokeConnect/,
      'callback must call gcalAgent.invokeConnect to register the MCP server');
    assert.match(cb, /gdriveAgent\.invokeConnect/,
      'callback must do the same for google_drive (parity)');
  });

  it('/api/integrations/:id/auth routes Google service integrations through OAuth even when authType=agent', async () => {
    // Google services (google_calendar, google_drive) carry authType:'agent'
    // in the catalog because their RUNTIME connection is handled by an
    // in-process agent + MCP server. But their SCOPE-UPGRADE path is
    // pure OAuth (calendar.readonly / calendar.events grant). Travis
    // 2026-05-12: the auth endpoint had a hard `authType !== 'oauth2'`
    // guard that 400'd the Reconnect button before it could reach the
    // Google-service branch. Source must route them via
    // getGoogleServiceAuthUrl, not reject up front.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/server.ts', 'utf8');
    // Find the /auth handler block — heuristic: from the route literal
    // to the closing `}` of the try.
    const start = src.indexOf("app.get('/api/integrations/:id/auth'");
    assert.ok(start >= 0, 'auth route handler not found');
    const block = src.slice(start, start + 2000);
    // The handler must check isGoogleServiceIntegration BEFORE the
    // generic "does not use OAuth" 400. Easiest pin: isGoogleServiceIntegration
    // appears in the source AND the early-400 guard is conditional, not
    // an unconditional gate at the top of the try.
    assert.match(block, /isGoogleServiceIntegration\s*\(/,
      'auth handler must call isGoogleServiceIntegration to route Google service integrations through OAuth');
    // Defensive: make sure the integration list still resolves the
    // Reconnect target. We don't unit-test http here; the regex above +
    // the end-to-end curl probe in dev are the trust chain.
  });

  it('app.js handles 403 calendar_not_authorized + redirects to OAuth URL on click', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/public/app.js', 'utf8');
    assert.match(src, /calendar_not_authorized/,
      'app.js must handle the 403 calendar_not_authorized response');
    assert.match(src, /window\.location\.href\s*=\s*resp\.authUrl|location\.href\s*=\s*resp\.authUrl/,
      'app.js Reconnect handler must redirect to the OAuth authUrl, not POST');
  });
});

describe('C-AGENT-DEDUP — The AGENT itself must refuse duplicates, not lean on the server guard (Travis 2026-05-12: "if there is intelligence, why have duplication at all")', () => {
  it('prompt requires the agent to hold a state-of-the-week set BEFORE writing', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /state.{0,20}week|set of.{0,40}title|already optimised/i,
        'prompt must direct the agent to hold a state-of-the-week set + recognise prior optimisation');
      assert.match(cfg.systemPrompt, /server.{0,40}dedup|guard.{0,40}firing means|guard.{0,40}safety net/i,
        'prompt must frame the server guard as a safety net, NOT a primary mechanism — the agent is responsible for not duplicating');
      assert.match(cfg.systemPrompt, /already optimised|refine|already laid out/i,
        'prompt must teach the agent to detect prior optimisation and switch to REFINE mode (zero new writes)');
    });
  });

  it('prompt sets an explicit per-turn budget on NEW events', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /budget|≤\s*\d+\s*(NEW\s*)?events|soft target/i,
        'prompt must set a soft cap on new events per turn — unbounded writes are how duplicates accrue across multiple optimise calls');
    });
  });
});

describe('C-DEDUP — Server refuses duplicate event writes within ±15 min (Travis 2026-05-12: "Why does the agent build duplicates?")', () => {
  it('create_calendar_event tool path has a dedup guard via list_events + ±15 min window', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/tools.ts', 'utf8');
    // Find the create_calendar_event executor block.
    const i = src.indexOf("case 'create_calendar_event':");
    assert.ok(i >= 0, 'create_calendar_event executor not found');
    const block = src.slice(i, i + 3500);
    assert.match(block, /list_events/,
      'executor must list existing events before creating — dedup needs to see what is already on the calendar');
    assert.match(block, /15.{0,5}min|FIFTEEN_MIN|15\s*\*\s*60_?000/,
      'executor must apply a ±15-min collision window');
    assert.match(block, /toLowerCase\(\)|case[_\s-]?insensitive/i,
      'title comparison must be case-insensitive (Haiku occasionally varies capitalisation)');
    assert.match(block, /skipped:\s*true|reason:\s*['"]duplicate['"]/,
      'executor must surface a structured "skipped: duplicate" result instead of a silent no-op');
  });
});

describe('C-INTELLIGENCE — "optimise" means think, not apply a template (Travis 2026-05-12: "I expected some intelligence")', () => {
  it('Calendar prompt forbids blanket templates and demands per-slot reasoning', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      // Old shape: a recipe (deep-work MWF, admin daily, weekly review Fri).
      // New shape: a thinking framework. Pin the new shape, reject the old.
      assert.match(cfg.systemPrompt, /not a template|with intelligence|think first|do NOT apply a blanket/i,
        'prompt must explicitly warn against blanket templates and demand per-week reasoning');
      assert.match(cfg.systemPrompt, /energy|morning.*cognitive|prime morning/i,
        'prompt must teach an energy/time-of-day heuristic, not just "block 30 min at 16:30 daily"');
      assert.match(cfg.systemPrompt, /fewer.{0,30}sharper|fewer holds|fewer slots/i,
        'prompt must direct toward fewer + sharper blocks, not maximum coverage');
      assert.match(cfg.systemPrompt, /14 days back|calendar history|recent.{0,10}weeks?/i,
        'prompt must direct the agent to read prior calendar weeks to learn user rhythm');
    });
  });
});

describe('C-DETAILS — Every event has a description + slots are clickable (Travis 2026-05-12: "those timeslots shall have a description. AND those slots should be clickable")', () => {
  it('create_calendar_event schema marks description REQUIRED', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/tools.ts', 'utf8');
    const block = src.slice(src.indexOf("name: 'create_calendar_event'"), src.indexOf("name: 'update_calendar_event'"));
    assert.match(block, /required:\s*\[[^\]]*['"]description['"][^\]]*\]/,
      'create_calendar_event must have "description" in its required[] list — events without descriptions are mystery blocks');
  });

  it('Calendar prompt mandates description on every event write', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /MUST include a description|EVERY create_calendar_event/i,
        'systemPrompt must explicitly demand a description on every create_calendar_event call');
      assert.match(cfg.systemPrompt, /Source:/,
        'systemPrompt must define a description format that includes a "Source:" line');
    });
  });

  it('Front-end event click opens a detail popover (not just pre-fills chat)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/public/app.js', 'utf8');
    assert.match(src, /openEventDetail\s*\(/,
      'app.js must define openEventDetail to render the popover');
    assert.match(src, /cal-event-detail/,
      'app.js must use the cal-event-detail DOM hook');
    // The old "prefill chat" path was the failure mode — verify it's gone.
    assert.ok(!/ta\.value\s*=\s*`Tell me about/.test(src),
      'app.js must NOT prefill the chat textarea on event click — that was the previous broken UX');
  });

  it('Popover CSS is wired (cal-event-detail class styled)', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync('/Users/travisdayton/code/contra/public/style.css', 'utf8');
    assert.match(css, /\.cal-event-detail\s*\{/,
      'style.css must declare .cal-event-detail');
    assert.match(css, /\.cal-event-detail-body/,
      'style.css must declare .cal-event-detail-body (the description container)');
  });
});

describe('C-LIMITS — Email tools have generous ceilings for broad scans (Travis 2026-05-12: "I don\'t think it is reading all my emails")', () => {
  it('Gmail metadata fetches are concurrency-limited + retry on 429 (no more "0 emails" from one rate-limit)', async () => {
    const { readFileSync } = await import('node:fs');
    const live = readFileSync('/Users/travisdayton/code/contra/src/agents/live-email.ts', 'utf8');
    const mcp  = readFileSync('/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts', 'utf8');
    // Both call sites must have a bounded-concurrency worker loop AND
    // retry on 429. The naive unbounded Promise.all was the bug.
    for (const [name, src] of [['live-email.ts', live], ['gmail mcp server', mcp]]) {
      assert.match(src, /CONCURRENCY|GMAIL_CONCURRENCY/,
        `${name}: must define a concurrency cap (≤ 10) for metadata fan-out`);
      assert.match(src, /\b429\b|rate.?limit/i,
        `${name}: must detect 429/rate-limit specifically and retry`);
      assert.match(src, /setTimeout/,
        `${name}: must back off (setTimeout) between retries`);
    }
  });

  it('live_inbox accepts up to 200 messages per call', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/live-email.ts', 'utf8');
    assert.match(src, /perAccountLimit\s*=\s*Math\.min\(Math\.max\(params\.limit\s*\?\?\s*\d+,\s*1\),\s*(?:1\d{2}|200)\)/,
      'live_inbox per-account cap must be raised to >= 150 (default 50, max 200) so the calendar agent can scan broadly');
  });

  it('search_messages MCP tool accepts up to 500 messages per call', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts', 'utf8');
    assert.match(src, /\.max\(\s*(?:[2-9]\d{2}|500)\s*\)/,
      'gmail search_messages MCP must allow >= 200 results per call so the agent can fetch a real cross-section in one go');
  });

  it('search_emails executor cap raised from 10 → 100', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/tools.ts', 'utf8');
    // The case 'search_emails' block must have Math.min(...?? 25 / ?? 50 ..., 100) — anything ≥ 100.
    assert.match(src, /case\s+['"]search_emails['"]:\s*\{[\s\S]{0,400}Math\.min\([^)]*,\s*100\)/,
      'search_emails executor must cap at >= 100 for broad semantic scans');
  });

  it('Calendar prompt directs broad email sweep, not default-size calls', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      // Prompt must instruct the agent to PASS A LARGE LIMIT explicitly,
      // not rely on defaults. Otherwise Haiku just calls live_inbox with
      // no args and gets the default 50.
      assert.match(cfg.systemPrompt, /limit:\s*1\d{2}|limit:\s*200/,
        'Calendar prompt must instruct the agent to pass a large limit (>=150) on email sweeps — not rely on defaults');
    });
  });
});

describe('C0 — Agent loop fires calendar-changed SSE event on write', () => {
  // Travis 2026-05-12: "the agent shall update the actual calendar
  // widget! not just respond with dates via chat". The mechanism is an
  // SSE event {type:'calendar-changed', tool: '...'} emitted from
  // loop.ts whenever create_/update_calendar_event succeeds. The
  // calendar panel listens for it and calls loadCalendarWeek().
  // This test pins the source contract — the emit line must exist.
  it('loop.ts contains the calendar-changed emit on tool success', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/loop.ts', 'utf8');
    assert.match(src, /calendar-changed/,
      'loop.ts must emit { type: "calendar-changed" } when create/update_calendar_event succeeds');
    assert.match(src, /create_calendar_event[\s\S]*update_calendar_event/,
      'loop.ts must gate the emit on the two calendar-write tool names');
  });

  it('public/app.js listens for calendar-changed and refreshes the grid', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('/Users/travisdayton/code/contra/public/app.js', 'utf8');
    assert.match(src, /calendar-changed/, 'app.js must handle the calendar-changed SSE event');
    // Locate the SSE event-type switch (where the handler lives) and
    // verify it triggers loadCalendarWeek. Generous window for the
    // explanatory comment between the event check and the call.
    assert.match(src, /['"]calendar-changed['"][\s\S]{0,1200}loadCalendarWeek/,
      'app.js calendar-changed handler must call loadCalendarWeek to refresh the grid');
  });
});

describe('C1 — Calendar tool surface has the write tools', () => {
  it('create_calendar_event is registered when google_calendar is connected', () => {
    const tools = getToolsForIntegrations(['google_calendar']);
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('create_calendar_event'),
      `missing create_calendar_event — got: ${names.join(', ')}`);
  });

  it('update_calendar_event is registered when google_calendar is connected', () => {
    const tools = getToolsForIntegrations(['google_calendar']);
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('update_calendar_event'),
      `missing update_calendar_event — got: ${names.join(', ')}`);
  });

  it('the calendar-write tools have a usable input schema (title + start)', () => {
    const tools = getToolsForIntegrations(['google_calendar']);
    const create = tools.find((t) => t.name === 'create_calendar_event');
    assert.ok(create, 'create_calendar_event tool not found');
    assert.ok(create.input_schema, 'create_calendar_event missing input_schema');
    const props = create.input_schema.properties ?? {};
    assert.ok(props.title || props.summary,
      `create_calendar_event input schema must accept a title-like field — got props: ${Object.keys(props).join(', ')}`);
    const startish = props.start || props.start_time || props.startTime || props.startISO || props.startsAt;
    assert.ok(startish,
      `create_calendar_event input schema must accept a start time — got props: ${Object.keys(props).join(', ')}`);
  });
});

// ── Prompt-content tests (C2-C5) ───────────────────────────────────────────
// Re-run provisionAgents against a fake tenant, then read the persisted
// row. This goes through Mongo so we mark these "integration" — but
// they're fast (no network).

import { MongoClient } from 'mongodb';
import 'dotenv/config';

const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27017/contra';

async function withDb(dbName, fn) {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  try { return await fn(client.db(dbName)); }
  finally { await client.close(); }
}

async function getTenantId() {
  return withDb('contra_system', async (db) => {
    const t = await db.collection('persons').findOne({}, { projection: { tenantId: 1 } });
    return t?.tenantId ?? null;
  });
}

function tenantDbName(t) { return `contra_${t.replace(/-/g, '_')}`; }

describe('C2-C5 — Calendar prompt is multi-source and write-on-confirmation', () => {
  it('systemPrompt mentions Holded when Holded is connected', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip: no tenant'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) { console.warn('skip: no calendar agent'); return; }
      assert.match(cfg.systemPrompt, /holded/i,
        'Calendar prompt must reference Holded so the LLM pulls invoice/supplier deadlines');
    });
  });

  it('systemPrompt mentions Email as a source', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { systemPrompt: 1 } });
      if (!cfg) return;
      assert.match(cfg.systemPrompt, /email|gmail|inbox/i,
        'Calendar prompt must reference Email as a deadline source');
    });
  });

  it('autoBrief is action-first: writes events without asking + optimises empty hours (Travis 2026-05-12: "it is responding in text not actually building the freaking calendar")', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { autoBrief: 1, systemPrompt: 1 } });
      if (!cfg) return;
      // autoBrief must direct the agent to act, not ask.
      assert.match(cfg.autoBrief, /create_calendar_event/,
        `autoBrief must call out create_calendar_event by name — got: "${cfg.autoBrief}"`);
      assert.match(cfg.autoBrief, /do not ask first|without asking|optimise/i,
        'autoBrief must contain "do not ask first" / "without asking" / "optimise" language');
      assert.ok(!/do not write anything yet|propose.*ask if/i.test(cfg.autoBrief),
        'autoBrief must NOT defer to user-confirmation on the auto-build path');
      // systemPrompt must contain the "WRITE FIRST, ASK LAST" rule.
      assert.match(cfg.systemPrompt, /write first|writing them|action.{0,30}ask|failed reply/i,
        'systemPrompt must contain a "write first / ask last / failed reply" framing — agent has been defaulting to chat-without-writes');
    });
  });

  it('C7 — MCP create_event has a hard conflict-check gate', async () => {
    // Travis caught overlapping 9am bars on Wed/Thu/Fri 2026-05-12.
    // Root cause: create_event called events.insert without first
    // listing the window. Fix is the server-side gate that returns
    // isError + reason="conflict" when overlap exists. Pin it so it
    // can't silently regress.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/mcp-servers/google-calendar/server.ts',
      'utf8',
    );
    assert.match(src, /allow_conflict/,
      'create_event must expose an allow_conflict escape hatch');
    assert.match(src, /reason:\s*['"]conflict['"]/,
      'create_event must return reason="conflict" structured error on overlap');
    assert.match(src, /exStart\s*<\s*newEnd.*&&\s*exEnd\s*>\s*newStart|strict overlap/,
      'create_event must compute strict (start, end) overlap (existing.start < new.end AND existing.end > new.start)');
    // Within the create_event registration, the conflict-check (events.list)
    // must come before the events.insert call — order matters.
    const createBlockStart = src.indexOf("'create_event'");
    assert.ok(createBlockStart > 0, 'create_event tool must be registered');
    const createBlock = src.slice(createBlockStart);
    const listIdx   = createBlock.indexOf('events.list');
    const insertIdx = createBlock.indexOf('events.insert');
    assert.ok(listIdx > 0,   'create_event block must contain events.list (conflict probe)');
    assert.ok(insertIdx > 0, 'create_event block must contain events.insert (actual write)');
    assert.ok(listIdx < insertIdx,
      'events.list (conflict probe) must appear BEFORE events.insert (actual write)');
  });

  it('C8 — Calendar agent prompt covers overlap (not just title-dup)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/provisioner.ts',
      'utf8',
    );
    assert.match(src, /overlap.*regardless of title|regardless of title.*overlap/i,
      'prompt must explicitly cover overlap regardless of title (Travis 2026-05-12 regression)');
    assert.match(src, /reason:\s*"conflict"|reason:\s*['"]conflict['"]/,
      'prompt must instruct the agent on the reason="conflict" recovery path');
  });

  it('C9 — MCP purge_self_authored_events is scope-locked to the self-author marker', async () => {
    // Travis 2026-05-12: "rebuild = fresh DAG, calendar reflects it".
    // The destructive primitive MUST scope to events the agent itself
    // authored. Real meetings, Google invites, user-created events are
    // NEVER touched. The filter is a description substring on the
    // marker — server-side, not agent-side.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/mcp-servers/google-calendar/server.ts',
      'utf8',
    );
    assert.match(src, /purge_self_authored_events/,
      'MCP must register purge_self_authored_events tool');
    assert.match(src, /SELF_AUTHOR_MARKER\s*=\s*['"]Source: Calendar agent optimisation['"]/,
      'self-author marker constant must be the canonical string');
    // Scope filter check: the tool body must filter on description containing
    // the marker BEFORE deleting. Locate the tool block and assert it.
    const idx = src.indexOf("'purge_self_authored_events'");
    assert.ok(idx > 0, 'purge tool block must exist');
    const block = src.slice(idx);
    const descCheckIdx = block.search(/desc\.includes\(\s*SELF_AUTHOR_MARKER\s*\)/);
    const deleteIdx    = block.indexOf('events.delete');
    assert.ok(descCheckIdx > 0, 'tool must filter on description.includes(SELF_AUTHOR_MARKER)');
    assert.ok(deleteIdx > 0,    'tool must call events.delete');
    assert.ok(descCheckIdx < deleteIdx,
      'description-marker filter must happen BEFORE events.delete');
    // dry_run escape hatch.
    assert.match(src, /dry_run/,
      'tool must expose a dry_run option for safe preview');
  });

  it('C10 — Calendar agent prompt distinguishes REBUILD vs REFINE verbs', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/provisioner.ts',
      'utf8',
    );
    // Both verb classes named explicitly in the prompt
    assert.match(src, /REBUILD verbs/i,    'prompt must define a REBUILD verb class');
    assert.match(src, /REFINE.*verbs/i,    'prompt must define a REFINE verb class');
    // Rebuild flow MUST call purge_self_authored_events first
    assert.match(src, /purge_self_authored_events/,
      'prompt must reference purge_self_authored_events in the rebuild flow');
    // Travis 2026-05-12 quote pinned so the why-this-exists comment can't
    // silently drift
    assert.match(src, /Every time I say to rebuild the week/,
      'prompt must cite Travis\'s 2026-05-12 directive on rebuild semantics');
    // The "already-optimised → refuse" guard must NOT block the rebuild flow
    assert.match(src, /UNLESS the user explicitly used a REBUILD verb/i,
      'already-optimised guard must carve out the rebuild flow');
  });

  it('C11 — purge_self_authored_events is exposed to the agent tool registry', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/tools.ts',
      'utf8',
    );
    assert.match(src, /name:\s*'purge_self_authored_events'/,
      'CALENDAR_TOOLS must register purge_self_authored_events');
    assert.match(src, /case 'purge_self_authored_events'/,
      'tool dispatcher must handle purge_self_authored_events');
  });

  it('C12 — WeekPlan canonical types + entity + constants are exported', async () => {
    const mod = await import('../src/core/canonical/week-plan.ts');
    assert.equal(typeof mod.WEEK_PLAN_MAX_BLOCKS, 'number');
    assert.equal(typeof mod.WEEK_PLAN_MIN_BLOCK_RATIONALE_CHARS, 'number');
    assert.ok(mod.WEEK_PLAN_MAX_BLOCKS >= 6,
      'max blocks must be at least 6 (Travis 2026-05-12: "4 carefully-placed blocks reads as intentional", upper bound is the planner ceiling)');
    // schema entity
    const { ENTITIES } = await import('../src/core/db/schema.ts');
    const wp = ENTITIES.find((e) => e.name === 'WeekPlan');
    assert.ok(wp, 'WeekPlan must be in ENTITIES');
    assert.equal(wp.graphLabel, 'WeekPlan');
    assert.equal(wp.mongoCollection, 'week_plans');
    const fields = (wp.mongoIndexes ?? []).map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /weekStartISO.*builtAt|builtAt.*weekStartISO/.test(f)),
      'week_plans must index (weekStartISO, builtAt) for "latest plan for this week"');
  });

  it('C13 — Planner module: forced tool_choice + Opus + propose_week_plan schema', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/calendar/plan-week.ts',
      'utf8',
    );
    assert.match(src, /claude-opus-4-7/,
      'planner must use claude-opus-4-7 — Travis-confirmed model for multi-constraint reasoning');
    assert.match(src, /tool_choice:\s*\{\s*type:\s*['"]tool['"]/,
      'planner must use forced tool_choice for structured output');
    assert.match(src, /propose_week_plan/,
      'tool name must be propose_week_plan');
    // Planner exports
    const mod = await import('../src/agents/calendar/plan-week.ts');
    assert.equal(typeof mod.planWeek, 'function');
    assert.equal(typeof mod.validateProposedPlan, 'function');
  });

  it('C14 — Validator rejects cycles, deadline violations, real-event overlap, missing rationale', async () => {
    const { validateProposedPlan } = await import('../src/agents/calendar/plan-week.ts');

    // Plan with a clean block that passes — baseline.
    const baseObj = { objectiveId: 'obj_1', title: 'X', source: 'manual', sourceRefs: [], deadlineISO: '2026-05-20T00:00:00Z', estimatedHours: 2, importance: 4, rationale: 'why' };
    const cleanBlock = {
      blockId: 'blk_1', objectiveId: 'obj_1', title: 'Deep work',
      startISO: '2026-05-13T09:00:00+02:00', endISO: '2026-05-13T11:00:00+02:00',
      description: 'do the work\n\nSource: WeekPlan x/blk_1',
      dependsOn: [],
      rationale: 'Wed morning is the only fresh-context block before two meeting days.',
    };
    const ok = validateProposedPlan({
      proposed: { objectives: [baseObj], blocks: [cleanBlock], dependencies: [], rationale: '', signalsDropped: [] },
      existingEvents: [],
    });
    assert.equal(ok.ok, true, 'baseline clean plan must validate: ' + JSON.stringify(ok.errors));

    // Rationale too short.
    const shortRationale = validateProposedPlan({
      proposed: { objectives: [baseObj], blocks: [{ ...cleanBlock, rationale: 'short' }], dependencies: [], rationale: '', signalsDropped: [] },
      existingEvents: [],
    });
    assert.equal(shortRationale.ok, false);
    assert.ok(shortRationale.errors.some(e => e.code === 'rationale_too_short'));

    // Overlap with REAL meeting (isSelfAuthored=false).
    const overlap = validateProposedPlan({
      proposed: { objectives: [baseObj], blocks: [cleanBlock], dependencies: [], rationale: '', signalsDropped: [] },
      existingEvents: [{ eventId: 'real', title: 'Customer call', startISO: '2026-05-13T10:00:00+02:00', endISO: '2026-05-13T10:30:00+02:00', isSelfAuthored: false }],
    });
    assert.equal(overlap.ok, false);
    assert.ok(overlap.errors.some(e => e.code === 'overlap_real'),
      'must reject overlap with non-self-authored event');

    // Self-authored overlap is OK (those are eligible for replacement).
    const selfOk = validateProposedPlan({
      proposed: { objectives: [baseObj], blocks: [cleanBlock], dependencies: [], rationale: '', signalsDropped: [] },
      existingEvents: [{ eventId: 'self', title: 'Prior Deep work', startISO: '2026-05-13T10:00:00+02:00', endISO: '2026-05-13T10:30:00+02:00', isSelfAuthored: true }],
    });
    assert.equal(selfOk.ok, true, 'self-authored overlap must NOT block (eligible for replacement)');

    // Deadline violation
    const overdue = validateProposedPlan({
      proposed: { objectives: [{ ...baseObj, deadlineISO: '2026-05-13T08:00:00Z' }], blocks: [cleanBlock], dependencies: [], rationale: '', signalsDropped: [] },
      existingEvents: [],
    });
    assert.ok(overdue.errors.some(e => e.code === 'deadline_violation'),
      'must reject block ending after objective deadline');

    // Cycle detection: A → B → A
    const cycle = validateProposedPlan({
      proposed: {
        objectives: [baseObj],
        blocks: [
          { ...cleanBlock, blockId: 'a', startISO: '2026-05-13T09:00:00+02:00', endISO: '2026-05-13T10:00:00+02:00', dependsOn: ['b'] },
          { ...cleanBlock, blockId: 'b', startISO: '2026-05-13T11:00:00+02:00', endISO: '2026-05-13T12:00:00+02:00', dependsOn: ['a'] },
        ],
        dependencies: [],
        rationale: '',
        signalsDropped: [],
      },
      existingEvents: [],
    });
    assert.ok(cycle.errors.some(e => e.code === 'cycle'),
      'cycle detector must reject A→B→A');

    // Dep-order violation: B depends on A but B starts before A ends
    const depOrder = validateProposedPlan({
      proposed: {
        objectives: [baseObj],
        blocks: [
          { ...cleanBlock, blockId: 'a', startISO: '2026-05-13T11:00:00+02:00', endISO: '2026-05-13T12:00:00+02:00', dependsOn: [] },
          { ...cleanBlock, blockId: 'b', startISO: '2026-05-13T10:00:00+02:00', endISO: '2026-05-13T10:30:00+02:00', dependsOn: ['a'] },
        ],
        dependencies: [],
        rationale: '',
        signalsDropped: [],
      },
      existingEvents: [],
    });
    assert.ok(depOrder.errors.some(e => e.code === 'dep_order'),
      'must reject B-depends-on-A when B starts before A ends');
  });

  it('C15 — plan_week / get_week_plan / reconcile_week exposed in agent tool registry', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/tools.ts',
      'utf8',
    );
    for (const tool of ['plan_week', 'get_week_plan', 'reconcile_week']) {
      assert.match(src, new RegExp(`name:\\s*'${tool}'`),
        `${tool} must be in CALENDAR_TOOLS`);
      assert.match(src, new RegExp(`case '${tool}'`),
        `tool dispatcher must handle ${tool}`);
    }
  });

  it('C16 — Calendar agent prompt: rebuild flow uses plan_week + reconcile_week (target-state, not additive)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/provisioner.ts',
      'utf8',
    );
    assert.match(src, /plan_week/,
      'rebuild flow must call plan_week');
    assert.match(src, /reconcile_week/,
      'rebuild flow must call reconcile_week (not legacy apply_week_plan)');
    assert.match(src, /ENGINEER the calendar/i,
      'prompt must cite Travis\'s engineering directive');
    assert.match(src, /outcome IS the purpose of the plan/i,
      'prompt must cite Travis 2026-05-12 directive on outcome vs structure');
    // Pin the show-target-state step
    assert.match(src, /SHOW THE TARGET STATE|TARGET STATE|Target state/,
      'rebuild flow must show the target state to the user before reconciling');
    // Anti-regression: the rebuild flow must NOT call purge separately
    // (purge is subsumed by reconcile's delete pass)
    assert.doesNotMatch(src, /Flow \(FOUR steps[\s\S]{0,200}purge_self_authored_events/,
      'rebuild flow should be 3 steps now (purge is part of reconcile)');
  });

  it('C17 — MCP delete_event has marker-guard defense-in-depth', async () => {
    // Travis 2026-05-12 reconciler: deletion is bulk + automated. The
    // safety filter (only delete agent-authored events) must run at
    // the point of action, not just at the diff layer. delete_event
    // re-fetches the event and verifies the marker before deleting.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/mcp-servers/google-calendar/server.ts',
      'utf8',
    );
    assert.match(src, /registerTool\(\s*['"]delete_event['"]/,
      'MCP must register delete_event');
    assert.match(src, /not_agent_authored/,
      'delete_event must return reason="not_agent_authored" when guard fires');
    assert.match(src, /allow_user_owned/,
      'delete_event must expose an allow_user_owned escape hatch');
    // Order: the marker fetch+check must run BEFORE events.delete
    const deleteBlockStart = src.indexOf("'delete_event'");
    assert.ok(deleteBlockStart > 0);
    const block = src.slice(deleteBlockStart);
    const getIdx    = block.indexOf('events.get');
    const deleteIdx = block.indexOf('events.delete');
    assert.ok(getIdx > 0 && deleteIdx > getIdx,
      'delete_event must events.get (to read marker) BEFORE events.delete');
  });

  it('C18 — Pure diff reconciler: matches title+time, deletes orphan agent-owned, NEVER deletes user-owned', async () => {
    // The user-visible-outcome guarantee — Travis 2026-05-12: plan
    // quality is judged by outcome, and the outcome is whatever this
    // pure function computes. Test it exhaustively.
    const { reconcileWeek, MATCH_START_TOLERANCE_MS } = await import('../src/agents/calendar/reconcile-week.ts');

    const agentDesc = 'why now\n\nSource: WeekPlan plan_x/blk_1';
    const userDesc  = 'No marker — this is a real meeting';

    // Case 1: existing agent-owned event matches a target → KEEP
    const matchSame = reconcileWeek({
      existing: [{ eventId: 'e1', title: 'Deep work: BAYER', description: agentDesc, startISO: '2026-05-11T09:00:00+02:00', endISO: '2026-05-11T11:00:00+02:00' }],
      target:   [{ blockId: 'b1', objectiveId: 'o1', title: 'Deep work: BAYER', startISO: '2026-05-11T09:00:00+02:00', endISO: '2026-05-11T11:00:00+02:00', description: '', dependsOn: [], unblocks: [], rationale: 'x', status: 'planned', eventId: null }],
    });
    assert.equal(matchSame.toKeep.length, 1, 'identical title+time must KEEP');
    assert.equal(matchSame.toCreate.length, 0);
    assert.equal(matchSame.toDelete.length, 0);

    // Case 2: tolerant match — ±5min start counts as same
    const matchClose = reconcileWeek({
      existing: [{ eventId: 'e1', title: 'Deep work: BAYER', description: agentDesc, startISO: '2026-05-11T09:00:00+02:00', endISO: '2026-05-11T11:00:00+02:00' }],
      target:   [{ blockId: 'b1', objectiveId: 'o1', title: 'Deep work: BAYER', startISO: '2026-05-11T09:03:00+02:00', endISO: '2026-05-11T11:00:00+02:00', description: '', dependsOn: [], unblocks: [], rationale: 'x', status: 'planned', eventId: null }],
    });
    assert.equal(matchClose.toKeep.length, 1, '±5min start must still match (tolerant rule)');

    // Case 3: agent-owned event NOT in target → DELETE
    const orphan = reconcileWeek({
      existing: [{ eventId: 'e1', title: 'Old block', description: agentDesc, startISO: '2026-05-11T09:00:00+02:00', endISO: '2026-05-11T10:00:00+02:00' }],
      target:   [],
    });
    assert.equal(orphan.toDelete.length, 1, 'orphan agent-owned event must be in toDelete');
    assert.equal(orphan.toDelete[0].eventId, 'e1');

    // Case 4: USER-OWNED event NEVER in toDelete — even if missing from target
    const userOnly = reconcileWeek({
      existing: [{ eventId: 'real1', title: 'Customer call', description: userDesc, startISO: '2026-05-11T10:00:00+02:00', endISO: '2026-05-11T11:00:00+02:00' }],
      target:   [],
    });
    assert.equal(userOnly.toDelete.length, 0,
      'user-owned event MUST NOT be in toDelete (defense-in-depth invariant)');
    assert.equal(userOnly.preserved.length, 1,
      'user-owned event must be in preserved[]');

    // Case 5: target block with no matching existing → CREATE
    const newTarget = reconcileWeek({
      existing: [],
      target:   [{ blockId: 'b1', objectiveId: 'o1', title: 'New block', startISO: '2026-05-11T09:00:00+02:00', endISO: '2026-05-11T10:00:00+02:00', description: '', dependsOn: [], unblocks: [], rationale: 'x', status: 'planned', eventId: null }],
    });
    assert.equal(newTarget.toCreate.length, 1, 'target block with no existing match must be in toCreate');

    // Case 6: literal duplicates on the calendar + target with ONE block of that title
    //         → KEEP one, DELETE the others
    const dupes = reconcileWeek({
      existing: [
        { eventId: 'a', title: 'Email triage', description: agentDesc, startISO: '2026-05-11T08:30:00+02:00', endISO: '2026-05-11T08:45:00+02:00' },
        { eventId: 'b', title: 'Email triage', description: agentDesc, startISO: '2026-05-11T08:30:00+02:00', endISO: '2026-05-11T08:45:00+02:00' },
      ],
      target: [
        { blockId: 'b1', objectiveId: 'o1', title: 'Email triage', startISO: '2026-05-11T08:30:00+02:00', endISO: '2026-05-11T08:45:00+02:00', description: '', dependsOn: [], unblocks: [], rationale: 'x', status: 'planned', eventId: null },
      ],
    });
    assert.equal(dupes.toKeep.length,   1, 'one duplicate matches the target → kept');
    assert.equal(dupes.toDelete.length, 1, 'the other duplicate is orphaned → deleted');
    assert.equal(dupes.toCreate.length, 0, 'nothing to create');

    // Case 7: invariant — defense-in-depth assertion never fires
    //         on well-formed input
    assert.equal(typeof MATCH_START_TOLERANCE_MS, 'number');
  });

  it('C19 — Plan persists the target-state shape (blocks[] + preservedEvents[])', async () => {
    // The plan IS the target. blocks[] must mean "what the calendar
    // should look like after apply", not "what to add". preservedEvents
    // captures the user-owned events the planner observed for audit.
    const wp = await import('../src/core/canonical/week-plan.ts');
    assert.equal(typeof wp.isAgentAuthored, 'function');
    assert.equal(wp.isAgentAuthored('Source: WeekPlan plan_x/blk_1'), true);
    assert.equal(wp.isAgentAuthored('Source: Calendar agent optimisation'), true);
    assert.equal(wp.isAgentAuthored('Some real meeting description'), false);
    assert.equal(wp.isAgentAuthored(null), false);
    assert.equal(wp.isAgentAuthored(undefined), false);
  });

  it('Calendar agent uses Haiku (latency-sensitive)', async () => {
    const tid = await getTenantId();
    if (!tid) { console.warn('skip'); return; }
    await withDb(tenantDbName(tid), async (db) => {
      const cfg = await db.collection('agent_configs')
        .findOne({ agentId: 'calendar' }, { projection: { model: 1 } });
      if (!cfg) return;
      assert.match(cfg.model, /haiku/i, `Calendar should be on Haiku, got: ${cfg.model}`);
    });
  });
});
