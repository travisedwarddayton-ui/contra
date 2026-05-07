/**
 * Card emit/persist layer — writes Cards into the per-tenant cards collection
 * with structural validation of provenance (AP-07).
 *
 * Cards live in a per-tenant Mongo collection so primitives + UI both query
 * tenant-isolated rows. tenantId comes from typed-state inside agents,
 * never from caller-supplied input (AP-02).
 */

import { randomUUID } from 'node:crypto';
import { type Collection } from 'mongodb';
import { getTenantDb } from '../db/mongo.js';
import type { TenantId } from '../types/branded.js';
import type { Card, CardProvenance, NumberCard, Primitive } from './types.js';

// ---------------------------------------------------------------------------
// Per-tenant cards collection (lazy-created; indexes provisioned here)
// ---------------------------------------------------------------------------

/**
 * Per-tenant cards accessor. Indexes are provisioned by the schema-driven
 * `initTenantMongoDb()` (cards is declared in RUNTIME_COLLECTIONS) — every
 * tenant has the same base tables, so callers don't need to ensure indexes here.
 */
export async function cardsCol(tenantId: TenantId): Promise<Collection<Card>> {
  const db = await getTenantDb(tenantId);
  return db.collection<Card>('cards');
}

// ---------------------------------------------------------------------------
// Provenance builder — every Card MUST carry one (AP-07)
// ---------------------------------------------------------------------------

export function buildProvenance(p: {
  sources:     string[];
  primitive:   Primitive;
  rowCount:    number;
  params?:     Record<string, unknown>;
  windowStart?: Date | null;
  windowEnd?:   Date | null;
}): CardProvenance {
  return {
    sources:     p.sources,
    windowStart: p.windowStart?.toISOString() ?? null,
    windowEnd:   p.windowEnd?.toISOString() ?? null,
    rowCount:    p.rowCount,
    primitive:   p.primitive,
    params:      p.params ?? {},
    emittedAt:   new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// emit — single entry point for every agent that produces a Card
// ---------------------------------------------------------------------------

export interface EmitNumberCardParams {
  tenantId:    TenantId;
  title:       string;
  display:     string;
  value:       number;
  unit?:       string;
  subtitle?:   string;
  provenance:  CardProvenance;
}

export async function emitNumberCard(p: EmitNumberCardParams): Promise<NumberCard> {
  validateProvenance(p.provenance);

  const card: NumberCard = {
    cardId:     randomUUID(),
    version:    1,
    kind:       'number',
    title:      p.title,
    display:    p.display,
    value:      p.value,
    unit:       p.unit,
    subtitle:   p.subtitle,
    provenance: p.provenance,
  };

  const col = await cardsCol(p.tenantId);
  await col.insertOne(card);
  return card;
}

// ---------------------------------------------------------------------------
// Validation — fails fast on missing provenance (AP-07 isn't optional)
// ---------------------------------------------------------------------------

function validateProvenance(p: CardProvenance): void {
  if (!Array.isArray(p.sources) || p.sources.length === 0) {
    throw new Error('Card provenance.sources must be non-empty');
  }
  if (typeof p.rowCount !== 'number' || p.rowCount < 0) {
    throw new Error('Card provenance.rowCount must be a non-negative number');
  }
  if (!p.primitive) {
    throw new Error('Card provenance.primitive is required');
  }
  if (!p.emittedAt) {
    throw new Error('Card provenance.emittedAt is required');
  }
}
