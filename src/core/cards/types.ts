/**
 * Card — the single output contract per ADF AP-03.
 *
 * "All agent outputs are Card objects; no raw prose tables."
 *
 * Every Card carries provenance: which sources it pulled from, the time
 * window, the row count, the primitive that produced it, and the params.
 * This is AP-07 (auditability end-to-end) at the data-output layer.
 *
 * Phase 2 introduces the bare-minimum Card shape with one chart kind
 * (`number`) — sufficient for the cashflow agent's first multi-source
 * Card. Future phases extend with the remaining five chart kinds
 * (line, bar, distribution, etc.) per AP-04.
 */

export type Primitive =
  | 'trend'
  | 'rank'
  | 'distribution'
  | 'anomaly'
  | 'funnel'
  | 'cohort'
  /** Phase 2 placeholder — a single aggregated value, no time dimension. */
  | 'number';

/**
 * Provenance — the audit trail that follows every Card.
 * Required (AP-07).
 */
export interface CardProvenance {
  /** Which integration agents contributed data (e.g. ['stripe-agent','holded-agent']). */
  sources: string[];
  /** ISO start of the time window the data covers, or null if windowless. */
  windowStart: string | null;
  /** ISO end of the time window. */
  windowEnd: string | null;
  /** Total rows the underlying primitives processed. */
  rowCount: number;
  /** Primitive that produced this Card. */
  primitive: Primitive;
  /** Parameters passed to the primitive (e.g. window:'7d'). */
  params: Record<string, unknown>;
  /** When this Card was produced (server time). */
  emittedAt: string;
}

/**
 * A single-value "number" card — the simplest visualisation.
 */
export interface NumberCard {
  cardId:      string;
  version:     1;                    // load-bearing per AP-08
  kind:        'number';
  title:       string;
  /** Display value, e.g. "€12,345.67" or "127". */
  display:     string;
  /** Raw numeric value for downstream aggregation / drill. */
  value:       number;
  /** Optional unit/currency code. */
  unit?:       string;
  /** Optional sub-text shown beneath the number, e.g. "vs €10k last week". */
  subtitle?:   string;
  provenance:  CardProvenance;
}

/**
 * Discriminated union — extended in future phases.
 */
export type Card = NumberCard;
