import { accountPlanPrice } from '@trace-flow/pricing';
import { formatNumber, formatPercent } from '@/lib/format';
import { isCostUnknown } from './costCoverage';
import type { UpstreamAccountRow } from './types';

type UsageReporting = Pick<UpstreamAccountRow, 'usage_missing_count' | 'request_count'>;

/** Every execution lacked usage, so token sums would read as a fabricated zero. */
export function isUsageUnavailable(row: UsageReporting): boolean {
  return row.request_count > 0 && row.usage_missing_count === row.request_count;
}

/** Some executions lacked usage, so the sums beside this note are a lower bound. */
export function missingUsageNote(row: UsageReporting): string | null {
  if (row.usage_missing_count === 0 || isUsageUnavailable(row)) return null;
  return `${formatNumber(row.usage_missing_count)} without usage`;
}

export function tokenCell(
  row: Pick<UpstreamAccountRow, 'usage_missing_count' | 'request_count'>,
  value: number,
): string {
  return isUsageUnavailable(row) ? '-' : formatNumber(value);
}

/** Reasoning is part of output, so it is shown as a share rather than a separate bucket. */
export function reasoningShare(
  row: Pick<
    UpstreamAccountRow,
    'usage_missing_count' | 'request_count' | 'output_tokens' | 'reasoning_tokens'
  >,
): string {
  if (isUsageUnavailable(row) || row.output_tokens === 0) return '-';
  return formatPercent((row.reasoning_tokens / row.output_tokens) * 100);
}

export function successRate(
  row: Pick<UpstreamAccountRow, 'request_count' | 'error_count'>,
): string {
  if (row.request_count === 0) return '-';
  return formatPercent(((row.request_count - row.error_count) / row.request_count) * 100);
}

/** Partial gaps stay visible next to the sums they qualify. */
export function usageGapNote(
  row: Pick<UpstreamAccountRow, 'usage_missing_count' | 'request_count' | 'unclassified_tokens'>,
): string | null {
  const notes: string[] = [];
  const missing = missingUsageNote(row);
  if (missing) notes.push(missing);
  if (row.unclassified_tokens > 0) {
    notes.push(`${formatNumber(row.unclassified_tokens)} unclassified`);
  }
  return notes.length > 0 ? notes.join(', ') : null;
}

export function estimatedCost(row: UpstreamAccountRow): number | null {
  return isCostUnknown(row) ? null : row.total_cost_usd;
}

export function costGapNote(row: UpstreamAccountRow): string | null {
  const notes = [
    [row.cost_partial_count, 'partial'],
    [row.cost_unpriced_count, 'unpriced'],
    [row.cost_unassessed_count, 'not assessed'],
  ] as const;
  const parts = notes
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${formatNumber(count)} ${label}`);
  if (row.cost_coverage_ratio !== null && row.cost_coverage_ratio < 1) {
    parts.push(`${formatPercent(row.cost_coverage_ratio * 100)} of tokens priced`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

/** An exporter that could not read the plan says unknown, which is not worth a label. */
export function planLabel(row: Pick<UpstreamAccountRow, 'plan'>): string | null {
  if (row.plan === 'unknown') return null;
  return accountPlanPrice(row.plan)?.label ?? null;
}
