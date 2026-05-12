/**
 * BullMQ — per-tenant job queues.
 *
 * Every Queue and Worker carries `prefix: bullmqPrefixForTenant(tenantId)`
 * so all underlying Redis keys live under `tenant:<id>:bull:…`. This is the
 * load-bearing isolation primitive for Redis (see data-model brick §"Redis isolation").
 *
 * Queue names — keep them short and grep-able:
 *   refresh   — scheduled per-integration sync
 *   reauth    — token-expired retry / nudge user to reconnect
 *   delivery  — outbound channel-message delivery via OpenClaw
 *
 * Pattern: jobs carry { tenantId, agentId, integrationId } in their data and
 * the worker invokes the LangGraph state graph via thread_id. Workers are
 * registered process-wide once at startup; they receive jobs for ALL tenants
 * but only via prefix-scoped Queue instances, so the per-tenant boundary is
 * enforced when the job is enqueued, not when consumed.
 *
 * IMPORTANT: workers process tenant-scoped queues by binding to the prefix
 * pattern. Each tenant gets its own queue instance per queue name; one
 * Worker per tenant per queue is the simplest correct model. We pool worker
 * creation lazily on first job enqueue to avoid N×M idle worker overhead.
 */

import { Queue, Worker, type ConnectionOptions, type WorkerOptions, type JobsOptions, type Job } from 'bullmq';
import {
  getRedisOptions,
  bullmqPrefixForTenant,
} from '../db/redis.js';
import type { TenantId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// Queue names — single source of truth
// ---------------------------------------------------------------------------

export const QUEUE_REFRESH  = 'refresh';
export const QUEUE_REAUTH   = 'reauth';
export const QUEUE_DELIVERY = 'delivery';

export type QueueName = typeof QUEUE_REFRESH | typeof QUEUE_REAUTH | typeof QUEUE_DELIVERY;

// ---------------------------------------------------------------------------
// Job payload shape — every queued job carries enough context for a worker
// to invoke the right LangGraph state graph for the right tenant.
// ---------------------------------------------------------------------------

export interface BaseJobPayload {
  tenantId: TenantId;
  /** The agent module that owns the workflow — e.g. 'stripe-agent', 'cashflow'. */
  agentId: string;
  /** The Lobster-style sub-workflow within the agent (e.g. 'refresh', 'reauth'). */
  workflow: string;
  /** The integration this job pertains to, if any. Used by audit + filtering. */
  integrationId?: string;
  /** Free-form args passed to the graph as initial state. */
  args?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Queue + Worker pools
// ---------------------------------------------------------------------------

const _queues  = new Map<string, Queue>();
const _workers = new Map<string, Worker>();

function key(tenantId: TenantId, queueName: QueueName): string {
  return `${tenantId}::${queueName}`;
}

function connection(): ConnectionOptions {
  return getRedisOptions();
}

/**
 * Get (or lazily create) a tenant-scoped Queue instance. Caller does not
 * need to worry about lifecycle — the queue is reused across requests.
 */
export function getQueue(tenantId: TenantId, queueName: QueueName): Queue {
  const k = key(tenantId, queueName);
  let q = _queues.get(k);
  if (q) return q;
  q = new Queue(queueName, {
    connection: connection(),
    prefix: bullmqPrefixForTenant(tenantId),
  });
  _queues.set(k, q);
  return q;
}

// ---------------------------------------------------------------------------
// Job enqueue helpers
// ---------------------------------------------------------------------------

/**
 * Enqueue a one-shot job (run once as soon as a worker is free).
 */
export async function enqueueJob(
  tenantId: TenantId,
  queueName: QueueName,
  payload: BaseJobPayload,
  jobOptions?: JobsOptions,
): Promise<string> {
  if (payload.tenantId !== tenantId) {
    throw new Error(
      `enqueueJob: payload.tenantId (${payload.tenantId}) does not match queue tenantId (${tenantId})`,
    );
  }
  const q = getQueue(tenantId, queueName);
  const job = await q.add(payload.workflow, payload, {
    removeOnComplete: { age: 86400, count: 1000 },
    removeOnFail:     { age: 7 * 86400 },
    attempts:         3,
    backoff:          { type: 'exponential', delay: 5000 },
    ...jobOptions,
  });
  return job.id ?? '';
}

/**
 * Enqueue a recurring (cron-style) scheduled job. Repeats per BullMQ's
 * repeat semantics; the previous instance with the same `repeatJobKey` is
 * replaced so re-scheduling is idempotent.
 *
 * Use `repeatJobKey` namespaced by integrationId+workflow so re-connecting
 * an integration doesn't double-schedule.
 */
export async function scheduleRecurring(
  tenantId: TenantId,
  queueName: QueueName,
  payload: BaseJobPayload,
  pattern: { every?: number; pattern?: string },
  repeatJobKey: string,
): Promise<void> {
  if (payload.tenantId !== tenantId) {
    throw new Error(
      `scheduleRecurring: payload.tenantId (${payload.tenantId}) does not match queue tenantId (${tenantId})`,
    );
  }
  const q = getQueue(tenantId, queueName);
  await q.add(payload.workflow, payload, {
    repeat: {
      ...(pattern.every    !== undefined ? { every:   pattern.every }   : {}),
      ...(pattern.pattern  !== undefined ? { pattern: pattern.pattern } : {}),
    },
    jobId: repeatJobKey,
    removeOnComplete: { age: 86400, count: 100 },
    removeOnFail:     { age: 7 * 86400 },
  });
}

/**
 * Drain all jobs (active + waiting + scheduled) for a tenant on a queue.
 * Used when an integration is disconnected or a tenant is deleted.
 *
 * Ordering matters in BullMQ v5+: scheduler-owned child jobs (id pattern
 * `repeat:<hash>:<timestamp>`) refuse direct `job.remove()` and throw
 * "belongs to a job scheduler and cannot be removed directly". The fix
 * is to:
 *   1. Remove the repeatable scheduler entries FIRST — this stops the
 *      scheduler from spawning new children.
 *   2. Then walk waiting/delayed/paused jobs and remove them. Already-
 *      spawned scheduler children are tagged with `repeatJobKey` (a
 *      BullMQ field set by the scheduler) — we skip those rather than
 *      try/catch on the underlying error, because that error path is
 *      version-fragile and would silently swallow other failures.
 */
export async function drainQueueForTenant(
  tenantId: TenantId,
  queueName: QueueName,
  filter?: (payload: BaseJobPayload) => boolean,
): Promise<number> {
  const q = getQueue(tenantId, queueName);
  let removed = 0;

  // Step 1 — kill the schedulers so no more children spawn.
  const repeatable = await q.getRepeatableJobs();
  for (const r of repeatable) {
    if (filter) {
      const cached = await q.getJob(r.id ?? '');
      const payload = cached?.data as BaseJobPayload | undefined;
      if (payload && !filter(payload)) continue;
    }
    await q.removeRepeatableByKey(r.key);
    removed += 1;
  }

  // Step 2 — walk pending jobs and remove ones we own. Scheduler-spawned
  // children are immutable individually; we skip them here. They become
  // garbage once their scheduler is gone and BullMQ will reap them on
  // its own cadence (removeOnComplete / removeOnFail bounds were set at
  // scheduleRecurring time).
  for (const state of ['waiting', 'delayed', 'paused'] as const) {
    const jobs = await q.getJobs([state]);
    for (const job of jobs) {
      const payload = job.data as BaseJobPayload | undefined;
      if (filter && payload && !filter(payload)) continue;
      // BullMQ v5 marks scheduler children with repeatJobKey on the job
      // options; older versions used `job.id?.startsWith('repeat:')`.
      // Check both to stay compatible.
      const opts = job.opts as { repeatJobKey?: string } | undefined;
      const isSchedulerChild = !!opts?.repeatJobKey || (typeof job.id === 'string' && job.id.startsWith('repeat:'));
      if (isSchedulerChild) continue;
      await job.remove();
      removed += 1;
    }
  }

  return removed;
}

// ---------------------------------------------------------------------------
// Worker registration — handler invokes the right LangGraph
// ---------------------------------------------------------------------------

export type JobHandler = (payload: BaseJobPayload, job: Job<BaseJobPayload>) => Promise<unknown>;

/**
 * Register a worker for a tenant×queue. The worker's prefix matches the
 * tenant's BullMQ prefix, so it only consumes jobs from that tenant's queue.
 *
 * Workers are pooled — calling registerWorker twice for the same
 * (tenantId, queueName) returns the existing instance.
 */
export function registerWorker(
  tenantId: TenantId,
  queueName: QueueName,
  handler: JobHandler,
  options?: Partial<WorkerOptions>,
): Worker {
  const k = key(tenantId, queueName);
  const existing = _workers.get(k);
  if (existing) return existing;

  const worker = new Worker(
    queueName,
    async (job) => handler(job.data as BaseJobPayload, job as Job<BaseJobPayload>),
    {
      connection: connection(),
      prefix: bullmqPrefixForTenant(tenantId),
      concurrency: 5,
      ...options,
    },
  );

  worker.on('error', (err) => {
    console.error(`[queue] worker error tenant=${tenantId} queue=${queueName}:`, err.message);
  });

  _workers.set(k, worker);
  return worker;
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

export async function closeAllQueues(): Promise<void> {
  await Promise.all(Array.from(_queues.values()).map(q => q.close()));
  await Promise.all(Array.from(_workers.values()).map(w => w.close()));
  _queues.clear();
  _workers.clear();
}
