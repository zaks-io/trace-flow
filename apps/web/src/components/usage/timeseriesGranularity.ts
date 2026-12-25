import type { BucketGranularity } from '@/lib/format';

const NS_PER_MS = 1_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOURLY_MAX_DAYS = 30;
const DAILY_MAX_DAYS = 180;
const HOURLY_RETENTION_DAYS = 90;

/**
 * The bucket size `llm_usage_timeseries` picks for a window. The rows cannot tell us: sparse
 * hourly rows can sit a day apart, and one row has no spacing at all. Mirrors the rollup
 * conditions in `pipes/llm_usage_timeseries.pipe`, where `dateDiff('day')` counts UTC midnights.
 */
export function timeseriesGranularity(
  { startTimeNs, endTimeNs }: { startTimeNs: number; endTimeNs: number },
  nowMs: number,
): BucketGranularity {
  const startMs = startTimeNs / NS_PER_MS;
  const endMs = endTimeNs / NS_PER_MS;
  const rangeDays = Math.floor(endMs / DAY_MS) - Math.floor(startMs / DAY_MS);
  if (rangeDays > DAILY_MAX_DAYS) return 'month';
  const hourlyRetained = startMs >= nowMs - HOURLY_RETENTION_DAYS * DAY_MS;
  return rangeDays <= HOURLY_MAX_DAYS && hourlyRetained ? 'hour' : 'day';
}
