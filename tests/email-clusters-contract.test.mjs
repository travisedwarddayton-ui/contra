/**
 * Email DAG β — contract tests.
 *
 * Travis 2026-05-12 directive — phase β layers Topic + Project +
 * Relationship over the α intent layer. These tests pin the phase β
 * contract so γ/δ can't silently regress it.
 *
 *   D10. ENTITIES schema declares Topic + Project + Relationship
 *   D11. Mongo indexes support the agent queries (status+lastActivityAt,
 *        promoted+lastActivityAt, totalCount, unique topicId on Project)
 *   D12. The canonical email-clusters.ts module declares the three
 *        soft-node shapes + the promotion gate constants + status-decay
 *        boundaries
 *   D13. Greedy clusterer: TOPIC_COSINE_THRESHOLD == 0.78, n-gram naming
 *        strips Re:/Fwd:, deriveTopicId is sha256-derived and stable
 *   D14. Relationship status decay buckets — active <14d, cooling 14-60d,
 *        dormant >60d — match relationshipStatusForAge()
 *   D15. persist-clusters.ts writes the β edge alphabet (IN_TOPIC,
 *        PROMOTED_TO, IN_PROJECT, HAS_RELATIONSHIP_WITH) + uses stable
 *        hash-derived IDs (sha256/createHash) + the project promotion
 *        gate (shouldPromoteToProject) honours the canonical constants
 *   D16. EmailClusterGraph topology — load_threads → cluster_topics →
 *        compute_relationships → persist, fail-closed at every node
 *   D17. Gmail MCP exposes the four β query tools (query_projects,
 *        query_active_relationships, query_dormant_relationships,
 *        query_topic_summary)
 *   D18. gmail-agent refresh fires runEmailClusterRefresh after
 *        extract_intent in a cluster_refresh node
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ENTITIES } from '../src/core/db/schema.ts';

describe('D10 — Schema declares Topic + Project + Relationship', () => {
  for (const name of ['Topic', 'Project', 'Relationship']) {
    it(`${name} entity exists with matching graphLabel`, () => {
      const e = ENTITIES.find((x) => x.name === name);
      assert.ok(e, `${name} missing from ENTITIES`);
      assert.equal(e.graphLabel, name);
      assert.ok(e.mongoKey, `${name} must declare mongoKey`);
      assert.ok(e.graphKey, `${name} must declare graphKey`);
    });
  }
});

describe('D11 — Mongo indexes support β agent queries', () => {
  it('Topic indexes (promoted, lastActivityAt) + (messageCount desc)', () => {
    const e = ENTITIES.find((x) => x.name === 'Topic');
    const idx = e.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /promoted.{0,30}lastActivityAt/i.test(f)),
      'Topic must index { promoted, lastActivityAt } for "promoted topics view"');
    assert.ok(fields.some((f) => /messageCount/.test(f)),
      'Topic must index messageCount for ranked topic lists');
  });
  it('Project indexes (status, lastActivityAt) + UNIQUE topicId', () => {
    const e = ENTITIES.find((x) => x.name === 'Project');
    const idx = e.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    assert.ok(fields.some((f) => /status.{0,30}lastActivityAt/i.test(f)),
      'Project must index { status, lastActivityAt }');
    const topicIdIdx = idx.find((i) => 'topicId' in i.fields);
    assert.ok(topicIdIdx, 'Project must have a topicId index');
    assert.equal(topicIdIdx.unique, true,
      'topicId index on Project must be UNIQUE — a topic promotes to at most one project');
  });
  it('Relationship indexes UNIQUE counterpartyAddress + (status, lastActivityAt) + totalCount', () => {
    const e = ENTITIES.find((x) => x.name === 'Relationship');
    const idx = e.mongoIndexes ?? [];
    const fields = idx.map((i) => JSON.stringify(i.fields));
    const cpaIdx = idx.find((i) => 'counterpartyAddress' in i.fields);
    assert.ok(cpaIdx, 'Relationship must index counterpartyAddress');
    assert.equal(cpaIdx.unique, true, 'counterpartyAddress index must be UNIQUE');
    assert.ok(fields.some((f) => /status.{0,30}lastActivityAt/i.test(f)),
      'must index { status, lastActivityAt } for "active relationships" view');
    assert.ok(fields.some((f) => /totalCount/.test(f)),
      'must index totalCount for top-correspondents ranking');
  });
});

describe('D12 — Canonical types + constants are exported', () => {
  it('email-clusters.ts loads + declares the constants', async () => {
    const mod = await import('../src/core/canonical/email-clusters.ts');
    assert.equal(mod.TOPIC_COSINE_THRESHOLD, 0.78,
      'TOPIC_COSINE_THRESHOLD must be 0.78 (Travis 2026-05-12 calibration)');
    assert.equal(mod.PROJECT_MIN_MESSAGES, 7,
      'PROJECT_MIN_MESSAGES must be 7');
    assert.equal(mod.PROJECT_MIN_PARTICIPANTS, 3,
      'PROJECT_MIN_PARTICIPANTS must be 3');
    assert.equal(mod.PROJECT_MIN_LIFESPAN_DAYS, 14,
      'PROJECT_MIN_LIFESPAN_DAYS must be 14');
    assert.equal(typeof mod.relationshipStatusForAge, 'function',
      'relationshipStatusForAge must be exported');
  });
});

describe('D13 — Greedy clusterer behaviour', () => {
  it('deriveTopicId is sha256-derived and stable', async () => {
    const { deriveTopicId } = await import('../src/agents/email/cluster-topics.ts');
    const a = deriveTopicId('gmail:abc123');
    const b = deriveTopicId('gmail:abc123');
    const c = deriveTopicId('gmail:zzz999');
    assert.equal(a, b, 'same seed must produce same topicId');
    assert.notEqual(a, c, 'different seeds must produce different topicIds');
    assert.match(a, /^topic_[0-9a-f]{24}$/, 'topicId must be topic_<hex24>');
  });
  it('n-gram naming strips Re:/Fwd: + prefers common substrings', async () => {
    const { deriveTopicName } = await import('../src/agents/email/cluster-topics.ts');
    const name = deriveTopicName([
      'Re: Q4 contract review',
      'Fwd: Q4 contract review',
      'Q4 contract — sign-off',
    ]);
    // Should not contain the Re:/Fwd: prefix.
    assert.doesNotMatch(name, /^(re|fwd|fw)\s*:/i,
      'topic name must strip Re:/Fwd: prefixes');
    assert.match(name.toLowerCase(), /q4.*contract|contract.*q4/i,
      'topic name must surface the shared "Q4 contract" substring');
  });
  it('clusters identical-vector threads together; far-apart threads land in separate topics', async () => {
    const { clusterThreadsIntoTopics } = await import('../src/agents/email/cluster-topics.ts');
    const vSame    = [1, 0, 0, 0];
    const vAlsoSame = [0.95, 0.05, 0, 0]; // very close to vSame
    const vOther   = [0, 0, 1, 0];
    const r = await clusterThreadsIntoTopics(
      [
        { threadId: 't1', subject: 'Q4 contract',        representativeText: 'a', participants: ['x@y'], messageCount: 2, firstSeenAt: new Date('2026-04-01'), lastActivityAt: new Date('2026-04-10') },
        { threadId: 't2', subject: 'Re: Q4 contract',    representativeText: 'b', participants: ['z@y'], messageCount: 3, firstSeenAt: new Date('2026-04-02'), lastActivityAt: new Date('2026-04-12') },
        { threadId: 't3', subject: 'Office snacks order', representativeText: 'c', participants: ['o@y'], messageCount: 1, firstSeenAt: new Date('2026-04-05'), lastActivityAt: new Date('2026-04-05') },
      ],
      {
        cosineThreshold: 0.78,
        embedFn: async () => [vSame, vAlsoSame, vOther],
      },
    );
    assert.equal(r.topics.length, 2, 'expected 2 topics from 2 distinct vector clusters');
    const assignByThread = Object.fromEntries(r.assignments.map(a => [a.threadId, a.topicId]));
    assert.equal(assignByThread.t1, assignByThread.t2,
      'two near-identical-vector threads must land in the same topic');
    assert.notEqual(assignByThread.t1, assignByThread.t3,
      'orthogonal-vector thread must land in a separate topic');
  });
});

describe('D14 — Relationship status decay buckets', () => {
  it('active <14d, cooling 14-60d, dormant >60d', async () => {
    const { relationshipStatusForAge } = await import('../src/core/canonical/email-clusters.ts');
    assert.equal(relationshipStatusForAge(0),  'active');
    assert.equal(relationshipStatusForAge(13), 'active');
    assert.equal(relationshipStatusForAge(14), 'cooling');
    assert.equal(relationshipStatusForAge(59), 'cooling');
    assert.equal(relationshipStatusForAge(60), 'dormant');
    assert.equal(relationshipStatusForAge(365), 'dormant');
  });
});

describe('D15 — Persist layer writes the β edge alphabet + uses stable IDs', () => {
  it('persist-clusters.ts merges IN_TOPIC, PROMOTED_TO, IN_PROJECT, HAS_RELATIONSHIP_WITH', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/core/canonical/persist-clusters.ts',
      'utf8',
    );
    for (const edge of ['IN_TOPIC', 'PROMOTED_TO', 'IN_PROJECT', 'HAS_RELATIONSHIP_WITH']) {
      assert.match(src, new RegExp(edge),
        `persist-clusters must MERGE the [:${edge}] edge`);
    }
  });
  it('uses sha256 / createHash for derived IDs', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/core/canonical/persist-clusters.ts',
      'utf8',
    );
    assert.match(src, /sha256|createHash/,
      'persist-clusters must use sha256-based ID derivation for idempotency');
  });
  it('shouldPromoteToProject honours the three canonical gates', async () => {
    const { shouldPromoteToProject } = await import('../src/core/canonical/persist-clusters.ts');
    const base = {
      topicId: 'topic_x', seedThreadId: 's', name: 'n', topParticipants: [],
      threadCount: 5, firstSeenAt: new Date(), lastActivityAt: new Date(),
      lifespanDays: 30, promoted: false,
      messageCount: 7, participantCount: 3,
    };
    assert.equal(shouldPromoteToProject(base), true, 'gates met → promote');
    assert.equal(shouldPromoteToProject({ ...base, messageCount: 6 }),     false, 'msg<7 must not promote');
    assert.equal(shouldPromoteToProject({ ...base, participantCount: 2 }), false, 'participants<3 must not promote');
    assert.equal(shouldPromoteToProject({ ...base, lifespanDays: 13 }),    false, 'lifespan<14 must not promote');
  });
});

describe('D16 — EmailClusterGraph topology', () => {
  it('graph builds with the four expected nodes + mark_failed', async () => {
    const { buildEmailClusterGraph } = await import('../src/agents/email/cluster-graph.ts');
    const g = buildEmailClusterGraph();
    const c = g.compile();
    const gg = c.getGraph();
    const nodes = typeof gg.nodes.keys === 'function'
      ? Array.from(gg.nodes.keys())
      : Object.keys(gg.nodes);
    for (const n of ['load_threads', 'cluster_topics', 'compute_relationships', 'persist', 'mark_failed']) {
      assert.ok(nodes.includes(n), `EmailClusterGraph missing node "${n}". Got: ${nodes.join(', ')}`);
    }
  });
  it('runEmailClusterRefresh is exported', async () => {
    const mod = await import('../src/agents/email/cluster-graph.ts');
    assert.equal(typeof mod.runEmailClusterRefresh, 'function');
  });
});

describe('D17 — Gmail MCP exposes the four β query tools', () => {
  it('server.ts registers query_projects / _active_relationships / _dormant_relationships / _topic_summary', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/mcp-servers/gmail/server.ts',
      'utf8',
    );
    for (const tool of [
      'query_projects',
      'query_active_relationships',
      'query_dormant_relationships',
      'query_topic_summary',
    ]) {
      assert.match(src, new RegExp(`registerTool\\(\\s*['"]${tool}['"]`),
        `Gmail MCP must register the ${tool} tool`);
    }
  });
});

describe('D18 — gmail-agent refresh fires EmailClusterGraph', () => {
  it('graph.ts has a cluster_refresh node that calls runEmailClusterRefresh', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      '/Users/travisdayton/code/contra/src/agents/gmail/graph.ts',
      'utf8',
    );
    assert.match(src, /addNode\(\s*['"]cluster_refresh['"]/,
      'gmail-agent refresh graph must have a cluster_refresh node');
    assert.match(src, /runEmailClusterRefresh/,
      'cluster_refresh node must invoke runEmailClusterRefresh');
  });
});
