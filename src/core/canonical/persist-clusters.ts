/**
 * Persist phase β output — topics, projects, relationships.
 *
 * Writes to BOTH stores (Mongo durability + FalkorDB graph walk):
 *
 *   - Mongo: topics / projects / relationships collections
 *   - FalkorDB nodes: :Topic / :Project / :Relationship
 *   - FalkorDB edges:
 *       (:Thread)-[:IN_TOPIC]->(:Topic)
 *       (:Topic)-[:PROMOTED_TO]->(:Project)
 *       (:Thread)-[:IN_PROJECT]->(:Project)
 *       (:Contact)-[:HAS_RELATIONSHIP_WITH]->(:Relationship)
 *
 * Idempotent: all writes use MERGE / upsert keyed by stable
 * sha256-derived IDs (topicId from seedThreadId, projectId from
 * topicId, relationshipId from counterpartyAddress). Repeated runs
 * over the same window do not duplicate.
 *
 * Promotion rule: a :Topic that meets
 *   messageCount     ≥ PROJECT_MIN_MESSAGES (7)
 *   participantCount ≥ PROJECT_MIN_PARTICIPANTS (3)
 *   lifespanDays     ≥ PROJECT_MIN_LIFESPAN_DAYS (14)
 * is upserted as a :Project. Promotion is one-way: once promoted, the
 * :Project persists even if a future pass would no longer satisfy
 * the gates. Project name + status are user-editable post-creation
 * and the cluster pass respects userEditedAt — it will not stomp a
 * user-set name/status on subsequent passes.
 */

import { createHash } from 'node:crypto';
import { getTenantDb } from '../db/mongo.js';
import { graphWrite } from '../db/graph.js';
import type { TenantId } from '../types/branded.js';
import type {
  CanonicalTopic,
  CanonicalProject,
  CanonicalRelationship,
} from './email-clusters.js';
import {
  PROJECT_MIN_MESSAGES,
  PROJECT_MIN_PARTICIPANTS,
  PROJECT_MIN_LIFESPAN_DAYS,
} from './email-clusters.js';
import type { ClusterAssignment } from '../../agents/email/cluster-topics.js';

export interface PersistClustersResult {
  topicsWritten:        number;
  projectsPromoted:     number;
  relationshipsWritten: number;
  threadTopicEdges:     number;
  threadProjectEdges:   number;
  statusFlips:          number;
}

function deriveProjectId(topicId: string): string {
  return 'proj_' + createHash('sha256').update(topicId).digest('hex').slice(0, 24);
}

/**
 * Per-topic project-promotion gate. Pure function — exported so the
 * contract tests can exercise it directly.
 */
export function shouldPromoteToProject(t: CanonicalTopic): boolean {
  return t.messageCount     >= PROJECT_MIN_MESSAGES
      && t.participantCount >= PROJECT_MIN_PARTICIPANTS
      && t.lifespanDays     >= PROJECT_MIN_LIFESPAN_DAYS;
}

export async function persistClusterRefresh(opts: {
  tenantId:      TenantId;
  topics:        CanonicalTopic[];
  assignments:   ClusterAssignment[];
  relationships: CanonicalRelationship[];
}): Promise<PersistClustersResult> {
  const { tenantId, topics, assignments, relationships } = opts;
  const db = await getTenantDb(tenantId);
  const now = new Date();

  // ── 1. Topics ──────────────────────────────────────────────────────────
  let topicsWritten = 0;
  if (topics.length > 0) {
    await db.collection('topics').bulkWrite(
      topics.map(t => ({
        updateOne: {
          filter: { topicId: t.topicId },
          update: {
            $set: {
              seedThreadId:     t.seedThreadId,
              name:             t.name,
              topParticipants:  t.topParticipants,
              threadCount:      t.threadCount,
              messageCount:     t.messageCount,
              participantCount: t.participantCount,
              lastActivityAt:   t.lastActivityAt,
              lifespanDays:     t.lifespanDays,
              promoted:         t.promoted,
            },
            $setOnInsert: {
              topicId:     t.topicId,
              firstSeenAt: t.firstSeenAt,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    topicsWritten = topics.length;

    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (top:Topic { topicId: r.topicId })
       SET top.name             = r.name,
           top.seedThreadId     = r.seedThreadId,
           top.threadCount      = r.threadCount,
           top.messageCount     = r.messageCount,
           top.participantCount = r.participantCount,
           top.lifespanDays     = r.lifespanDays,
           top.lastActivityAt   = r.lastActivityAt,
           top.promoted         = r.promoted`,
      {
        rows: topics.map(t => ({
          topicId:          t.topicId,
          name:             t.name,
          seedThreadId:     t.seedThreadId,
          threadCount:      t.threadCount,
          messageCount:     t.messageCount,
          participantCount: t.participantCount,
          lifespanDays:     t.lifespanDays,
          lastActivityAt:   t.lastActivityAt.toISOString(),
          promoted:         t.promoted,
        })),
      },
    );
  }

  // ── 2. Thread → Topic edges ────────────────────────────────────────────
  let threadTopicEdges = 0;
  if (assignments.length > 0) {
    await db.collection('threads').bulkWrite(
      assignments.map(a => ({
        updateOne: {
          filter: { threadId: a.threadId },
          update: { $set: { topicId: a.topicId } },
        },
      })),
      { ordered: false },
    );
    await graphWrite(
      tenantId,
      `UNWIND $pairs AS pair
       MATCH (th:Thread { threadId: pair.threadId })
       MATCH (top:Topic { topicId:  pair.topicId })
       MERGE (th)-[:IN_TOPIC]->(top)`,
      { pairs: assignments },
    );
    threadTopicEdges = assignments.length;
  }

  // ── 3. Project promotion ───────────────────────────────────────────────
  const toPromote = topics.filter(shouldPromoteToProject);
  let projectsPromoted = 0;
  let threadProjectEdges = 0;

  if (toPromote.length > 0) {
    // Load existing projects so we don't stomp user-edited names/status.
    const existingByTopicId = new Map<string, CanonicalProject>();
    const existingDocs = await db.collection('projects').find(
      { topicId: { $in: toPromote.map(t => t.topicId) } },
      { projection: { _id: 0 } },
    ).toArray();
    for (const d of existingDocs as unknown as CanonicalProject[]) {
      // Mongo doesn't restore Date instances generically here.
      if (typeof d.firstSeenAt    === 'string') d.firstSeenAt    = new Date(d.firstSeenAt    as unknown as string);
      if (typeof d.lastActivityAt === 'string') d.lastActivityAt = new Date(d.lastActivityAt as unknown as string);
      if (typeof d.promotedAt     === 'string') d.promotedAt     = new Date(d.promotedAt     as unknown as string);
      if (typeof d.userEditedAt   === 'string') d.userEditedAt   = new Date(d.userEditedAt   as unknown as string);
      existingByTopicId.set(d.topicId, d);
    }

    const projects: CanonicalProject[] = toPromote.map(t => {
      const existing = existingByTopicId.get(t.topicId);
      // Respect user edits: if userEditedAt is set, keep their name +
      // status. Counters + activity always refresh.
      const name   = existing?.userEditedAt ? existing.name   : (existing?.name ?? t.name);
      const status = existing?.userEditedAt ? existing.status : (existing?.status ?? 'active');
      return {
        projectId:        deriveProjectId(t.topicId),
        topicId:          t.topicId,
        name,
        status,
        threadCount:      t.threadCount,
        messageCount:     t.messageCount,
        participantCount: t.participantCount,
        firstSeenAt:      existing?.firstSeenAt ?? t.firstSeenAt,
        lastActivityAt:   t.lastActivityAt,
        promotedAt:       existing?.promotedAt ?? now,
        userEditedAt:     existing?.userEditedAt ?? null,
      };
    });

    await db.collection('projects').bulkWrite(
      projects.map(p => ({
        updateOne: {
          filter: { projectId: p.projectId },
          update: {
            $set: {
              topicId:          p.topicId,
              name:             p.name,
              status:           p.status,
              threadCount:      p.threadCount,
              messageCount:     p.messageCount,
              participantCount: p.participantCount,
              lastActivityAt:   p.lastActivityAt,
            },
            $setOnInsert: {
              projectId:    p.projectId,
              firstSeenAt:  p.firstSeenAt,
              promotedAt:   p.promotedAt,
              userEditedAt: null,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    // Flip the topic's `promoted` flag so the UI can render the badge
    // without joining the projects collection on every read.
    await db.collection('topics').updateMany(
      { topicId: { $in: projects.map(p => p.topicId) } },
      { $set: { promoted: true } },
    );

    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (pr:Project { projectId: r.projectId })
       SET pr.topicId          = r.topicId,
           pr.name             = r.name,
           pr.status           = r.status,
           pr.threadCount      = r.threadCount,
           pr.messageCount     = r.messageCount,
           pr.participantCount = r.participantCount,
           pr.lastActivityAt   = r.lastActivityAt,
           pr.promotedAt       = r.promotedAt
       WITH pr, r
       MATCH (top:Topic { topicId: r.topicId })
       SET top.promoted = true
       MERGE (top)-[:PROMOTED_TO]->(pr)`,
      {
        rows: projects.map(p => ({
          projectId:        p.projectId,
          topicId:          p.topicId,
          name:             p.name,
          status:           p.status,
          threadCount:      p.threadCount,
          messageCount:     p.messageCount,
          participantCount: p.participantCount,
          lastActivityAt:   p.lastActivityAt.toISOString(),
          promotedAt:       p.promotedAt.toISOString(),
        })),
      },
    );

    // Thread → Project edges, derived from assignments whose topicId
    // matches a promoted topic.
    const projectIdByTopic = new Map(projects.map(p => [p.topicId, p.projectId]));
    const tpEdges = assignments
      .map(a => {
        const projectId = projectIdByTopic.get(a.topicId);
        return projectId ? { threadId: a.threadId, projectId } : null;
      })
      .filter((x): x is { threadId: string; projectId: string } => x !== null);
    if (tpEdges.length > 0) {
      await graphWrite(
        tenantId,
        `UNWIND $pairs AS pair
         MATCH (th:Thread   { threadId:  pair.threadId })
         MATCH (pr:Project  { projectId: pair.projectId })
         MERGE (th)-[:IN_PROJECT]->(pr)`,
        { pairs: tpEdges },
      );
      threadProjectEdges = tpEdges.length;
    }

    projectsPromoted = projects.length;
  }

  // ── 4. Relationships + status-flip count ───────────────────────────────
  let statusFlips = 0;
  let relationshipsWritten = 0;
  if (relationships.length > 0) {
    // Diff status against previous pass to count flips.
    const prev = await db.collection('relationships').find(
      { relationshipId: { $in: relationships.map(r => r.relationshipId) } },
      { projection: { _id: 0, relationshipId: 1, status: 1 } },
    ).toArray();
    const prevStatus = new Map(prev.map((r: any) => [r.relationshipId as string, r.status as string]));
    for (const r of relationships) {
      const before = prevStatus.get(r.relationshipId);
      if (before && before !== r.status) statusFlips += 1;
    }

    await db.collection('relationships').bulkWrite(
      relationships.map(r => ({
        updateOne: {
          filter: { relationshipId: r.relationshipId },
          update: {
            $set: {
              counterpartyAddress:   r.counterpartyAddress,
              counterpartyName:      r.counterpartyName,
              counterpartyDomain:    r.counterpartyDomain,
              sentCount:             r.sentCount,
              receivedCount:         r.receivedCount,
              totalCount:            r.totalCount,
              lastInboundAt:         r.lastInboundAt,
              lastOutboundAt:        r.lastOutboundAt,
              lastActivityAt:        r.lastActivityAt,
              status:                r.status,
              daysSinceLastActivity: r.daysSinceLastActivity,
            },
            $setOnInsert: {
              relationshipId: r.relationshipId,
              firstSeenAt:    r.firstSeenAt,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );

    await graphWrite(
      tenantId,
      `UNWIND $rows AS r
       MERGE (rel:Relationship { relationshipId: r.relationshipId })
       SET rel.counterpartyAddress = r.counterpartyAddress,
           rel.counterpartyDomain  = r.counterpartyDomain,
           rel.sentCount           = r.sentCount,
           rel.receivedCount       = r.receivedCount,
           rel.totalCount          = r.totalCount,
           rel.status              = r.status,
           rel.lastActivityAt      = r.lastActivityAt,
           rel.daysSinceLastActivity = r.daysSinceLastActivity
       WITH rel, r
       MERGE (c:Contact { address: r.counterpartyAddress })
       MERGE (c)-[:HAS_RELATIONSHIP_WITH]->(rel)`,
      {
        rows: relationships.map(r => ({
          relationshipId:        r.relationshipId,
          counterpartyAddress:   r.counterpartyAddress,
          counterpartyDomain:    r.counterpartyDomain,
          sentCount:             r.sentCount,
          receivedCount:         r.receivedCount,
          totalCount:            r.totalCount,
          status:                r.status,
          lastActivityAt:        r.lastActivityAt.toISOString(),
          daysSinceLastActivity: r.daysSinceLastActivity,
        })),
      },
    );
    relationshipsWritten = relationships.length;
  }

  return {
    topicsWritten,
    projectsPromoted,
    relationshipsWritten,
    threadTopicEdges,
    threadProjectEdges,
    statusFlips,
  };
}
