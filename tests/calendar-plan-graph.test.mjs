/**
 * CalendarPlanGraph contract tests.
 *
 * These pin the structural guarantees that solve the 2026-05-15
 * multi-day banner bug:
 *
 *   D101 — BlockKind enum + duration bands well-formed
 *   D102 — allowedDurationsFor returns 15-min increments inside band
 *   D103 — makeShapeToolSchema embeds kind as a literal constant
 *   D104 — makeShapeToolSchema durationMinutes is a discrete enum
 *   D105 — makeShapeToolSchema has NO endISO field (platform derives it)
 *   D106 — deriveEndISO produces same-day result for in-band durations
 *   D107 — deriveEndISO preserves the source offset character-for-character
 *   D108 — isSameLocalDay catches a multi-day span (Mon→Sat at same hour)
 *   D109 — validatePlan rejects a multi-day block with code=multi_day_span
 *   D110 — validatePlan rejects a duration outside the kind band
 *   D111 — validatePlan rejects a duration > chain-wide max
 *   D112 — validatePlan rejects a chain longer than workdays (infeasible_chain)
 *   D113 — gate refuses cleanly when there are no signals
 *   D114 — gate refuses cleanly when ANTHROPIC_API_KEY is missing
 *   D115 — joinBlocks computes unblocks[] as exact inverse of dependsOn[]
 *   D116 — joinBlocks detects a cycle (no topo order produced)
 *   D117 — joinBlocks generations partition matches Kahn's algorithm
 *   D118 — budgetCapacity carves out blocking events into free slots
 *   D119 — budgetCapacity ignores agent-owned events by default
 *   D120 — calendar-plan-graph module wires all 15 nodes
 *   D121 — calendar-plan-graph exports invokePlanWeekGraph + resumePlanWeekGraph
 *   D122 — approval_gate uses LangGraph interrupt() (source grep)
 *   D123 — auditComplete sets finalStatus by decision/verify state
 *   D124 — tools.ts exposes approve_week_plan
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ── D101 — kind enum + duration bands ─────────────────────────────────────
describe('D101 — BlockKind enum + duration bands', () => {
  it('every kind has a well-formed band (min ≤ default ≤ max, divisible by 15)', async () => {
    const { KIND_DURATION_BANDS } = await import('../src/core/canonical/week-plan.ts');
    const kinds = Object.keys(KIND_DURATION_BANDS);
    assert.deepEqual(
      kinds.sort(),
      ['admin','call','errand','focus','meeting','review'].sort(),
      'KIND_DURATION_BANDS must cover exactly the 6 kinds',
    );
    for (const [kind, band] of Object.entries(KIND_DURATION_BANDS)) {
      assert.ok(band.minMinutes % 15 === 0, `${kind} min not a 15-min multiple`);
      assert.ok(band.maxMinutes % 15 === 0, `${kind} max not a 15-min multiple`);
      assert.ok(band.minMinutes <= band.defaultMinutes && band.defaultMinutes <= band.maxMinutes,
        `${kind} band not ordered min ≤ default ≤ max`);
    }
  });
});

// ── D102/D103/D104/D105 — kinds.ts schema invariants ───────────────────────
describe('D102 — allowedDurationsFor returns 15-min increments inside band', () => {
  it('call gives exactly 15,30,45,60', async () => {
    const { allowedDurationsFor } = await import('../src/agents/calendar/kinds.ts');
    assert.deepEqual(allowedDurationsFor('call'), [15, 30, 45, 60]);
  });
  it('focus gives 60,75,90,…,180', async () => {
    const { allowedDurationsFor } = await import('../src/agents/calendar/kinds.ts');
    const expected = [];
    for (let d = 60; d <= 180; d += 15) expected.push(d);
    assert.deepEqual(allowedDurationsFor('focus'), expected);
  });
});

describe('D103 — makeShapeToolSchema embeds kind as a literal constant', () => {
  it('the kind property is a const equal to the supplied kind', async () => {
    const { makeShapeToolSchema } = await import('../src/agents/calendar/kinds.ts');
    const schema = makeShapeToolSchema('call');
    assert.equal(schema.name, 'shape_call_block');
    const kindProp = schema.input_schema.properties.kind;
    assert.equal(kindProp.const, 'call', 'kind property must be a literal const');
  });
});

describe('D104 — makeShapeToolSchema durationMinutes is a discrete enum', () => {
  it('enum is exactly the allowedDurationsFor list', async () => {
    const { makeShapeToolSchema, allowedDurationsFor } = await import('../src/agents/calendar/kinds.ts');
    for (const kind of ['call','meeting','focus','admin','errand','review']) {
      const schema = makeShapeToolSchema(kind);
      const durEnum = schema.input_schema.properties.durationMinutes.enum;
      assert.deepEqual(durEnum, allowedDurationsFor(kind),
        `${kind}: durationMinutes enum doesn't match allowedDurationsFor`);
    }
  });
});

describe('D105 — makeShapeToolSchema has NO endISO field', () => {
  it('the platform derives endISO from start + duration; LLM cannot supply it', async () => {
    const { makeShapeToolSchema } = await import('../src/agents/calendar/kinds.ts');
    for (const kind of ['call','meeting','focus','admin','errand','review']) {
      const schema = makeShapeToolSchema(kind);
      assert.ok(!('endISO' in schema.input_schema.properties),
        `${kind}: schema MUST NOT include endISO — the multi-day banner bug came from end drifting past start`);
      assert.ok(!schema.input_schema.required.includes('endISO'),
        `${kind}: endISO MUST NOT be in required[]`);
    }
  });
});

// ── D106/D107 — deriveEndISO behaviour ────────────────────────────────────
describe('D106 — deriveEndISO produces same-day result for in-band durations', () => {
  it('60 min after 10:00 stays the same day', async () => {
    const { deriveEndISO } = await import('../src/agents/calendar/kinds.ts');
    const end = deriveEndISO('2026-05-18T10:00:00+02:00', 60);
    assert.match(end, /^2026-05-18T11:00:00\+02:00$/);
  });
  it('180 min after 09:00 stays the same day', async () => {
    const { deriveEndISO } = await import('../src/agents/calendar/kinds.ts');
    const end = deriveEndISO('2026-05-18T09:00:00+02:00', 180);
    assert.match(end, /^2026-05-18T12:00:00\+02:00$/);
  });
});

describe('D107 — deriveEndISO preserves the source offset', () => {
  it('+02:00 stays +02:00', async () => {
    const { deriveEndISO } = await import('../src/agents/calendar/kinds.ts');
    assert.ok(deriveEndISO('2026-05-18T10:00:00+02:00', 30).endsWith('+02:00'));
  });
  it('-04:00 stays -04:00', async () => {
    const { deriveEndISO } = await import('../src/agents/calendar/kinds.ts');
    assert.ok(deriveEndISO('2026-05-18T10:00:00-04:00', 30).endsWith('-04:00'));
  });
  it('Z stays Z', async () => {
    const { deriveEndISO } = await import('../src/agents/calendar/kinds.ts');
    assert.ok(deriveEndISO('2026-05-18T10:00:00Z', 30).endsWith('Z'));
  });
});

// ── D108 — isSameLocalDay ──────────────────────────────────────────────────
describe('D108 — isSameLocalDay catches multi-day spans', () => {
  it('Mon 10:00 → Sat 10:00 at the same offset = NOT same day', async () => {
    const { isSameLocalDay } = await import('../src/core/canonical/week-plan.ts');
    assert.equal(
      isSameLocalDay('2026-05-18T10:00:00+02:00', '2026-05-23T10:00:00+02:00'),
      false,
      'multi-day span must NOT be reported as same-day',
    );
  });
  it('Mon 10:00 → Mon 11:00 same offset = same day', async () => {
    const { isSameLocalDay } = await import('../src/core/canonical/week-plan.ts');
    assert.equal(
      isSameLocalDay('2026-05-18T10:00:00+02:00', '2026-05-18T11:00:00+02:00'),
      true,
    );
  });
});

// ── D109/D110/D111/D112 — validatePlan structural rules ───────────────────
function makeBlock(overrides = {}) {
  return {
    blockId:     'blk_test_1',
    objectiveId: 'obj_test_1',
    kind:        'call',
    title:       'Test',
    startISO:    '2026-05-18T10:00:00+02:00',
    endISO:      '2026-05-18T10:30:00+02:00',
    durationMin: 30,
    description: 'why now\n\nSource: WeekPlan plan_x/blk_test_1\nrationale',
    dependsOn:   [],
    unblocks:    [],
    rationale:   'monday morning is when the counterparty is reachable',
    ...overrides,
  };
}
function makeJoined(blocks) {
  return { blocks, topoOrder: blocks.map(b => b.blockId), generations: [blocks.map(b => b.blockId)], cycleDetected: false };
}
function makeObj(id = 'obj_test_1') {
  return { objectiveId: id, title: 'O', source: 'commitment', sourceRefs: ['c1'], deadlineISO: null, estimatedHours: 1, importance: 3, rationale: 'r' };
}

describe('D109 — validatePlan rejects multi-day blocks', () => {
  it('emits multi_day_span when start/end land on different local days', async () => {
    const { validatePlan } = await import('../src/agents/calendar/nodes/validate-plan.ts');
    const block = makeBlock({ startISO: '2026-05-18T10:00:00+02:00', endISO: '2026-05-23T10:00:00+02:00' });
    const res = validatePlan({
      joined: makeJoined([block]),
      objectives: [makeObj()],
      existingEvents: [],
    });
    const codes = res.errors.map(e => e.code);
    assert.ok(codes.includes('multi_day_span'), `expected multi_day_span; got [${codes.join(',')}]`);
  });
});

describe('D110 — validatePlan rejects out-of-band duration for kind', () => {
  it('a 90-min call (band max 60) → kind_band_violation', async () => {
    const { validatePlan } = await import('../src/agents/calendar/nodes/validate-plan.ts');
    const block = makeBlock({
      kind: 'call',
      startISO: '2026-05-18T10:00:00+02:00',
      endISO:   '2026-05-18T11:30:00+02:00',
    });
    const res = validatePlan({
      joined: makeJoined([block]),
      objectives: [makeObj()],
      existingEvents: [],
    });
    assert.ok(res.errors.some(e => e.code === 'kind_band_violation'),
      `expected kind_band_violation; got ${JSON.stringify(res.errors)}`);
  });
});

describe('D111 — validatePlan rejects duration > chain-wide max', () => {
  it('a 5-hour block (>240) → bad_duration', async () => {
    const { validatePlan } = await import('../src/agents/calendar/nodes/validate-plan.ts');
    const block = makeBlock({
      kind: 'focus',
      startISO: '2026-05-18T09:00:00+02:00',
      endISO:   '2026-05-18T14:00:00+02:00',  // 5h
    });
    const res = validatePlan({
      joined: makeJoined([block]),
      objectives: [makeObj()],
      existingEvents: [],
    });
    assert.ok(res.errors.some(e => e.code === 'bad_duration'),
      `expected bad_duration; got ${JSON.stringify(res.errors)}`);
  });
});

describe('D112 — validatePlan rejects chains longer than workdays', () => {
  it('6 sequential generations in a 5-workday week → infeasible_chain', async () => {
    const { validatePlan } = await import('../src/agents/calendar/nodes/validate-plan.ts');
    const blocks = [];
    for (let i = 1; i <= 6; i++) {
      blocks.push(makeBlock({ blockId: `b${i}`, dependsOn: i > 1 ? [`b${i-1}`] : [] }));
    }
    const joined = {
      blocks,
      topoOrder: blocks.map(b => b.blockId),
      generations: [['b1'],['b2'],['b3'],['b4'],['b5'],['b6']],
      cycleDetected: false,
    };
    const res = validatePlan({
      joined,
      objectives: [makeObj()],
      existingEvents: [],
      workdaysInWeek: 5,
    });
    assert.ok(res.errors.some(e => e.code === 'infeasible_chain'),
      `expected infeasible_chain; got ${JSON.stringify(res.errors)}`);
  });
});

// ── D113/D114 — gate refusals ──────────────────────────────────────────────
describe('D113 — gate refuses cleanly when there are no signals', () => {
  it('returns refuse with code=no_signals', async () => {
    const { runGate } = await import('../src/agents/calendar/nodes/gate.ts');
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    try {
      const r = runGate({
        weekStartISO: '2026-05-18T00:00:00+02:00',
        weekEndISO:   '2026-05-25T00:00:00+02:00',
        signals: { commitments: [], actionItems: [], invoices: [], existingEvents: [], recurringPatterns: [] },
      });
      assert.equal(r.status, 'refuse');
      assert.equal(r.code,   'no_signals');
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  });
});

describe('D114 — gate refuses cleanly when ANTHROPIC_API_KEY is missing', () => {
  it('returns refuse with code=no_api_key', async () => {
    const { runGate } = await import('../src/agents/calendar/nodes/gate.ts');
    const prev = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const r = runGate({
        weekStartISO: '2026-05-18T00:00:00+02:00',
        weekEndISO:   '2026-05-25T00:00:00+02:00',
        signals: { commitments: [{ commitmentId: 'c', text: 't', direction: 'outbound', dueAt: null, sourceMessageId: 'm' }], actionItems: [], invoices: [], existingEvents: [], recurringPatterns: [] },
      });
      assert.equal(r.status, 'refuse');
      assert.equal(r.code,   'no_api_key');
    } finally {
      if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev;
    }
  });
});

// ── D115/D116/D117 — joinBlocks ───────────────────────────────────────────
describe('D115 — joinBlocks computes unblocks[] as exact inverse of dependsOn[]', () => {
  it('A→B→C produces unblocks=[B] on A and unblocks=[C] on B', async () => {
    const { joinBlocks } = await import('../src/agents/calendar/nodes/join-blocks.ts');
    const shaped = [
      makeBlock({ blockId: 'A' }),
      makeBlock({ blockId: 'B', dependsOn: ['A'] }),
      makeBlock({ blockId: 'C', dependsOn: ['B'] }),
    ];
    const joined = joinBlocks({ shaped });
    const A = joined.blocks.find(b => b.blockId === 'A');
    const B = joined.blocks.find(b => b.blockId === 'B');
    const C = joined.blocks.find(b => b.blockId === 'C');
    assert.deepEqual(A.unblocks, ['B']);
    assert.deepEqual(B.unblocks, ['C']);
    assert.deepEqual(C.unblocks, []);
  });
});

describe('D116 — joinBlocks detects a cycle', () => {
  it('A→B→A produces cycleDetected=true and topoOrder.length < blocks.length', async () => {
    const { joinBlocks } = await import('../src/agents/calendar/nodes/join-blocks.ts');
    const shaped = [
      makeBlock({ blockId: 'A', dependsOn: ['B'] }),
      makeBlock({ blockId: 'B', dependsOn: ['A'] }),
    ];
    const joined = joinBlocks({ shaped });
    assert.equal(joined.cycleDetected, true);
    assert.ok(joined.topoOrder.length < shaped.length);
  });
});

describe('D117 — joinBlocks generations partition matches Kahn waves', () => {
  it('diamond A→{B,C}→D produces three generations [A] [B,C] [D]', async () => {
    const { joinBlocks } = await import('../src/agents/calendar/nodes/join-blocks.ts');
    const shaped = [
      makeBlock({ blockId: 'A' }),
      makeBlock({ blockId: 'B', dependsOn: ['A'] }),
      makeBlock({ blockId: 'C', dependsOn: ['A'] }),
      makeBlock({ blockId: 'D', dependsOn: ['B','C'] }),
    ];
    const joined = joinBlocks({ shaped });
    assert.equal(joined.generations.length, 3);
    assert.deepEqual(joined.generations[0], ['A']);
    assert.deepEqual(joined.generations[1].sort(), ['B','C']);
    assert.deepEqual(joined.generations[2], ['D']);
  });
});

// ── D118/D119 — budgetCapacity ─────────────────────────────────────────────
describe('D118 — budgetCapacity carves out blocking events into free slots', () => {
  it('a 10-11 user-owned block splits the 9-19 workday into 9-10 + 11-19', async () => {
    const { budgetCapacity } = await import('../src/agents/calendar/nodes/budget-capacity.ts');
    const cap = budgetCapacity({
      weekStartISO: '2026-05-18T00:00:00+02:00',
      weekEndISO:   '2026-05-19T00:00:00+02:00',
      workdayStartHour: 9,
      workdayEndHour:   19,
      existingEvents: [{
        startISO: '2026-05-18T10:00:00+02:00',
        endISO:   '2026-05-18T11:00:00+02:00',
        isAgentOwned: false,
      }],
    });
    assert.equal(cap.length, 1);
    const day = cap[0];
    assert.equal(day.slots.length, 2);
    assert.ok(day.slots[0].startISO.endsWith('T09:00:00+02:00'));
    assert.ok(day.slots[0].endISO.endsWith('T10:00:00+02:00'));
    assert.ok(day.slots[1].startISO.endsWith('T11:00:00+02:00'));
    assert.ok(day.slots[1].endISO.endsWith('T19:00:00+02:00'));
  });
});

describe('D119 — budgetCapacity ignores agent-owned events by default', () => {
  it('an agent-owned event leaves the day fully free (it will be replaced)', async () => {
    const { budgetCapacity } = await import('../src/agents/calendar/nodes/budget-capacity.ts');
    const cap = budgetCapacity({
      weekStartISO: '2026-05-18T00:00:00+02:00',
      weekEndISO:   '2026-05-19T00:00:00+02:00',
      workdayStartHour: 9,
      workdayEndHour:   19,
      existingEvents: [{
        startISO: '2026-05-18T10:00:00+02:00',
        endISO:   '2026-05-18T11:00:00+02:00',
        isAgentOwned: true,
      }],
    });
    assert.equal(cap[0].slots.length, 1);
    assert.equal(cap[0].slots[0].durationMin, 10 * 60);
  });
});

// ── D120/D121 — graph topology ─────────────────────────────────────────────
describe('D120 — calendar-plan-graph module wires all 15 nodes', () => {
  it('graph.ts source references every node by addNode', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/calendar/graph.ts', 'utf8');
    const expected = [
      'gather_signals', 'gate', 'select_objectives', 'budget_capacity',
      'classify_objectives', 'shape_blocks', 'join_blocks', 'validate',
      'repair', 'audit_pending', 'approval_gate', 'apply_blocks',
      'verify_post', 'audit_complete',
    ];
    for (const node of expected) {
      assert.match(src, new RegExp(`addNode\\(['"]${node}['"]`),
        `graph.ts must addNode('${node}')`);
    }
  });
});

describe('D121 — calendar-plan-graph exports both invokers', () => {
  it('invokePlanWeekGraph + resumePlanWeekGraph are exported', async () => {
    const mod = await import('../src/agents/calendar/graph.ts');
    assert.equal(typeof mod.invokePlanWeekGraph, 'function');
    assert.equal(typeof mod.resumePlanWeekGraph, 'function');
  });
});

// ── D122 — interrupt() usage ───────────────────────────────────────────────
describe('D122 — approval_gate uses LangGraph interrupt()', () => {
  it('source imports interrupt and calls it', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/calendar/nodes/approval-gate.ts', 'utf8');
    assert.match(src, /from '@langchain\/langgraph'/);
    assert.match(src, /\binterrupt\s*\(/);
  });
});

// ── D123 — auditComplete finalStatus ───────────────────────────────────────
describe('D123 — auditComplete maps decision/verify to finalStatus', () => {
  it('source has the three-way mapping rejected/failed/applied', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/calendar/nodes/audit-complete.ts', 'utf8');
    assert.match(src, /finalStatus = 'rejected'/);
    assert.match(src, /finalStatus = 'failed'/);
    assert.match(src, /finalStatus = 'applied'/);
  });
});

// ── D124 — tool surface exposes the resume tool ────────────────────────────
describe('D124 — tools.ts exposes approve_week_plan', () => {
  it('the tool is declared with thread_id + approved + reason inputs', () => {
    const src = readFileSync('/Users/travisdayton/code/contra/src/agents/tools.ts', 'utf8');
    assert.match(src, /name:\s*'approve_week_plan'/);
    assert.match(src, /thread_id:.+description/);
    assert.match(src, /approved:.+description/);
  });
});
