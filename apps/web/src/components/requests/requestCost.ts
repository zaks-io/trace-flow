import {
  GEN_AI,
  GEN_AI_COST,
  GEN_AI_USAGE,
  SOURCE_IMPORTED_EXECUTION,
  TRACE_FLOW,
} from '@trace-flow/otel-conventions';
import type { CanonicalCostReason } from '@trace-flow/pricing';
import { formatCostCompact } from '@/components/shared/BarCard';
import { importedCostStatusLabel } from '@/components/usage/costCoverage';
import { NO_USAGE, UNTYPED_TOKENS, readStoredNumber, type StoredMetric } from './requestUsage';

// Keep microdollar estimates readable and smaller provider charges distinct from zero.
export function formatRequestCost(dollars: number): string {
  if (dollars > 0 && dollars < 0.000001) return '<$0.000001';
  if (dollars > 0 && dollars < 0.001) return `$${dollars.toFixed(6)}`;
  return formatCostCompact(dollars);
}

type Attributes = Record<string, string>;

export interface RequestCost extends StoredMetric {
  /** Pricing outcome to show with the amount, or in its place. Null for a complete estimate. */
  status: string | null;
}

const REASON_NOTES: Record<CanonicalCostReason, string> = {
  usage_missing: NO_USAGE,
  model_unreported: 'The model that answered was not reported.',
  model_not_in_catalog: 'There is no price for this model.',
  service_tier_unreported: 'The service tier was not reported.',
  service_tier_unsupported: 'The reported service tier is not supported.',
  service_tier_rate_missing: 'There is no price for the reported service tier.',
  unclassified_tokens: UNTYPED_TOKENS,
  context_tier_unknown: 'The input size is unclear, so the rate is unknown.',
  cache_read_rate_missing: 'There is no price for cache reads.',
  cache_write_rate_missing: 'There is no price for cache writes.',
  cache_write_ttl_unknown: 'The cache write duration was not reported.',
};

function isKnownReason(reason: string): reason is CanonicalCostReason {
  return Object.hasOwn(REASON_NOTES, reason);
}

function reasonNotes(attrs: Attributes): string {
  const reasons = attrs[TRACE_FLOW.COST_REASONS]?.split(',') ?? [];
  const notes = reasons.map((reason) =>
    isKnownReason(reason) ? REASON_NOTES[reason] : 'Pricing gave a reason this page cannot read.',
  );
  return notes.length > 0 ? [...new Set(notes)].join(' ') : 'No reason was recorded.';
}

function importedCost(attrs: Attributes, value: number | null): RequestCost {
  const status = attrs[TRACE_FLOW.COST_STATUS];
  const label = importedCostStatusLabel(status);
  if (!status)
    return {
      value,
      status: label,
      note:
        value === null
          ? 'Pricing never ran for this request.'
          : 'No pricing assessment was recorded for this amount.',
    };
  if (value === null && (status === 'priced' || status === 'partial')) {
    return { value, status: 'Unavailable', note: 'The stored cost could not be read.' };
  }
  if (status === 'priced') return { value, status: null, note: null };
  return { value, status: label, note: reasonNotes(attrs) };
}

function missingProxyCostNote(attrs: Attributes): string {
  const input = readStoredNumber(attrs, GEN_AI_USAGE.INPUT_TOKENS);
  const output = readStoredNumber(attrs, GEN_AI_USAGE.OUTPUT_TOKENS);
  if (input === null && output === null) return NO_USAGE;
  // Decisions are only priced when both counts are present.
  if (attrs[GEN_AI.OPERATION_NAME] === 'decision' && (input === null || output === null)) {
    return 'Token usage was incomplete.';
  }
  return 'No price was recorded for this model.';
}

/** The stored estimate for a request. Never derived here: an absent estimate stays unknown. */
export function readRequestCost(attrs: Attributes): RequestCost {
  const value = readStoredNumber(attrs, GEN_AI_COST.TOTAL);
  if (attrs[TRACE_FLOW.SOURCE] === SOURCE_IMPORTED_EXECUTION) return importedCost(attrs, value);
  if (value !== null) return { value, status: null, note: null };
  return { value, status: 'Unavailable', note: missingProxyCostNote(attrs) };
}
