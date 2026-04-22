/**
 * Canonical Task
 *
 * Tasks are *derived* from source data (emails, calendar events, manual entry)
 * by the extraction pipeline. They are the atomic unit the 7-day optimizer
 * ranks.
 *
 * Storage:
 *   MongoDB:   tasks collection (per tenant) — full record
 *   FalkorDB:  Task node + edges to source entities
 *
 * FalkorDB graph additions:
 *   (Email)-[:TRIGGERS]->(Task)
 *   (CalendarEvent)-[:REQUIRES]->(Task)
 *   (Task)-[:BLOCKS]->(Task)
 *   (Task)-[:DUE_BEFORE]->(CalendarEvent)
 *   (Contact)-[:DELEGATED]->(Task)
 */

export type TaskStatus = 'open' | 'in_progress' | 'blocked' | 'done' | 'archived';
export type TaskPriority = 'low' | 'normal' | 'high';
export type TaskSource = 'email' | 'calendar' | 'manual';

export interface CanonicalTask {
  // ── Identity ───────────────────────────────────────────────────────────
  taskId:       string;          // PK — UUID
  tenantId:     string;
  source:       TaskSource;
  sourceId:     string;          // emailMessageId | calendarEventId | manual:<uuid>
  sourceAccountId?: string;      // for email: accountId of the inbox it came from

  // ── Content ────────────────────────────────────────────────────────────
  title:        string;          // imperative verb phrase, e.g. "Reply to Luis re: delivery"
  description:  string;          // 1–2 sentences of context

  // ── Temporal ───────────────────────────────────────────────────────────
  createdAt:    Date;            // when the task was extracted
  deadline:     Date | null;     // hard deadline from email/event context
  scheduledFor: Date | null;     // if user blocked time
  completedAt:  Date | null;

  // ── Relational ─────────────────────────────────────────────────────────
  assignedTo:    string;         // 'self' | contact email
  delegatedFrom: string | null;  // contact email — who asked
  relatedPeople: string[];       // contact emails mentioned
  relatedEvents: string[];       // calendar eventIds this task ties to
  blockedBy:     string[];       // taskIds
  blocks:        string[];       // taskIds

  // ── Priority signals (from extractor) ──────────────────────────────────
  explicitPriority: TaskPriority | null;
  urgencyMarkers:   string[];    // verbatim phrases: "ASAP", "por favor urgente", "EOD"

  // ── Status ─────────────────────────────────────────────────────────────
  status:                TaskStatus;
  extractionConfidence:  number;  // 0..1 from LLM — below ~0.5 we hide from ranking

  // ── Graph-only (stored in FalkorDB, not Mongo) ─────────────────────────
  // embedding: number[] — lives on the Task node's vector index
}

/**
 * Thin graph node shape — what lands in FalkorDB. Body-heavy fields
 * (description) stay in Mongo.
 */
export type TaskGraphNode = Pick<
  CanonicalTask,
  | 'taskId'
  | 'tenantId'
  | 'title'
  | 'deadline'
  | 'status'
  | 'source'
  | 'sourceId'
  | 'assignedTo'
  | 'explicitPriority'
>;
