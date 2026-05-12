/**
 * Per-counterparty relationship aggregator.
 *
 * Phase β.4 of the email DAG. Walks the per-tenant `emails` collection,
 * groups by counterparty address, and emits one CanonicalRelationship
 * row per address with sent/received counts, last-inbound/outbound
 * timestamps, and a bucketed activity status.
 *
 * The "counterparty" is whichever address is NOT one of the user's
 * connected mailbox addresses. For an outbound message that's any
 * non-me recipient (we count all of them); for inbound that's the
 * sender. We dedupe per address-per-day so a CC blast doesn't inflate
 * intensity.
 *
 * Status decay buckets (per src/core/canonical/email-clusters.ts):
 *   active   — interaction within 14d
 *   cooling  — 14-60d
 *   dormant  — >60d
 *
 * Idempotent: walks the full window each pass. ~50ms for 5k emails on
 * a single user's corpus.
 */

import { createHash } from 'node:crypto';
import { getTenantDb } from '../../core/db/mongo.js';
import type { TenantId } from '../../core/types/branded.js';
import {
  relationshipStatusForAge,
  type CanonicalRelationship,
} from '../../core/canonical/email-clusters.js';

export interface ComputeRelationshipsOpts {
  tenantId:    TenantId;
  /** Lowercased addresses the user owns. Anything else is a
   *  counterparty. */
  myAddresses: string[];
  /** Inclusive-start window for aggregation. Older emails aren't
   *  counted (keeps "lastActivityAt" meaningful even on backfilled
   *  data). */
  since?:      Date;
}

export interface ComputeRelationshipsResult {
  relationships: CanonicalRelationship[];
}

export function deriveRelationshipId(counterpartyAddress: string): string {
  return 'rel_' + createHash('sha256').update(counterpartyAddress.toLowerCase()).digest('hex').slice(0, 24);
}

export async function computeRelationships(
  opts: ComputeRelationshipsOpts,
): Promise<ComputeRelationshipsResult> {
  const { tenantId, myAddresses, since } = opts;
  const me = new Set(myAddresses.map(a => a.toLowerCase()));
  const db = await getTenantDb(tenantId);

  const filter: Record<string, unknown> = {};
  if (since) filter.receivedAt = { $gte: since };

  // We only need the envelope fields. Project lean to keep the cursor
  // cheap when a tenant has 50k+ emails.
  const cursor = db.collection('emails').find(filter, {
    projection: {
      _id: 0,
      messageId: 1,
      fromAddress: 1,
      fromName: 1,
      toAddresses: 1,
      ccAddresses: 1,
      receivedAt: 1,
    },
  }).sort({ receivedAt: 1 });

  interface Acc {
    counterpartyAddress: string;
    counterpartyName:    string | null;
    sentCount:           number;
    receivedCount:       number;
    firstSeenAt:         Date;
    lastInboundAt:       Date | null;
    lastOutboundAt:      Date | null;
    /** dedupe key per (counterparty, day, direction). Avoids one CC
     *  blast inflating intensity in either direction. */
    countedKeys:         Set<string>;
  }
  const byAddr = new Map<string, Acc>();

  const ensure = (addr: string, name: string | null, t: Date): Acc => {
    const key = addr.toLowerCase();
    let acc = byAddr.get(key);
    if (!acc) {
      acc = {
        counterpartyAddress: key,
        counterpartyName:    name,
        sentCount:           0,
        receivedCount:       0,
        firstSeenAt:         t,
        lastInboundAt:       null,
        lastOutboundAt:      null,
        countedKeys:         new Set(),
      };
      byAddr.set(key, acc);
    } else {
      // Keep the most recent observed display name.
      if (name && name.trim()) acc.counterpartyName = name;
      if (t < acc.firstSeenAt) acc.firstSeenAt = t;
    }
    return acc;
  };

  const dayBucket = (t: Date): string => t.toISOString().slice(0, 10);

  for await (const m of cursor) {
    const receivedAt: Date = m.receivedAt instanceof Date ? m.receivedAt : new Date(m.receivedAt);
    if (Number.isNaN(receivedAt.getTime())) continue;
    const fromAddress = String(m.fromAddress ?? '').toLowerCase();
    if (!fromAddress) continue;
    const isOutbound = me.has(fromAddress);

    if (isOutbound) {
      // OUTBOUND: counterparties are non-me recipients (to + cc).
      const recipients: string[] = [
        ...(Array.isArray(m.toAddresses) ? m.toAddresses : []),
        ...(Array.isArray(m.ccAddresses) ? m.ccAddresses : []),
      ]
        .map((s) => String(s ?? '').toLowerCase())
        .filter((s) => s && !me.has(s));
      for (const r of recipients) {
        const acc = ensure(r, null, receivedAt);
        const k = `out|${dayBucket(receivedAt)}`;
        if (acc.countedKeys.has(k)) continue;
        acc.countedKeys.add(k);
        acc.sentCount += 1;
        if (!acc.lastOutboundAt || receivedAt > acc.lastOutboundAt) acc.lastOutboundAt = receivedAt;
      }
    } else {
      // INBOUND: counterparty is the sender.
      const acc = ensure(fromAddress, m.fromName ?? null, receivedAt);
      const k = `in|${dayBucket(receivedAt)}`;
      if (acc.countedKeys.has(k)) continue;
      acc.countedKeys.add(k);
      acc.receivedCount += 1;
      if (!acc.lastInboundAt || receivedAt > acc.lastInboundAt) acc.lastInboundAt = receivedAt;
    }
  }

  const now = Date.now();
  const relationships: CanonicalRelationship[] = [];
  for (const acc of byAddr.values()) {
    const totalCount = acc.sentCount + acc.receivedCount;
    if (totalCount === 0) continue;
    const lastActivityAt = mostRecent([acc.lastInboundAt, acc.lastOutboundAt]) ?? acc.firstSeenAt;
    const daysSinceLastActivity = Math.max(
      0,
      Math.floor((now - lastActivityAt.getTime()) / 86400_000),
    );
    relationships.push({
      relationshipId:        deriveRelationshipId(acc.counterpartyAddress),
      counterpartyAddress:   acc.counterpartyAddress,
      counterpartyName:      acc.counterpartyName,
      counterpartyDomain:    acc.counterpartyAddress.includes('@')
        ? acc.counterpartyAddress.split('@')[1]
        : '',
      sentCount:             acc.sentCount,
      receivedCount:         acc.receivedCount,
      totalCount,
      firstSeenAt:           acc.firstSeenAt,
      lastInboundAt:         acc.lastInboundAt,
      lastOutboundAt:        acc.lastOutboundAt,
      lastActivityAt,
      status:                relationshipStatusForAge(daysSinceLastActivity),
      daysSinceLastActivity,
    });
  }

  // Sort by lastActivityAt desc for cheap downstream display.
  relationships.sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
  return { relationships };
}

function mostRecent(ds: Array<Date | null>): Date | null {
  let best: Date | null = null;
  for (const d of ds) {
    if (!d) continue;
    if (!best || d > best) best = d;
  }
  return best;
}
