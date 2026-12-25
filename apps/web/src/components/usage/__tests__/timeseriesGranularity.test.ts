import { describe, expect, it } from 'vitest';
import { timeseriesGranularity } from '../timeseriesGranularity';

const NOW = Date.UTC(2026, 11, 25, 12, 34);
const DAY_MS = 24 * 60 * 60 * 1000;

function granularity(startMs: number, endMs: number) {
  return timeseriesGranularity(
    { startTimeNs: startMs * 1_000_000, endTimeNs: endMs * 1_000_000 },
    NOW,
  );
}

describe('timeseriesGranularity', () => {
  it.each([
    [7, 'hour'],
    [30, 'hour'],
    [31, 'day'],
    [90, 'day'],
    [180, 'day'],
    [181, 'month'],
  ])('reads a trailing %i day window as %s buckets', (days, expected) => {
    expect(granularity(NOW - days * DAY_MS, NOW)).toBe(expected);
  });

  it('counts UTC midnights, so a full 31 day calendar month stays hourly', () => {
    expect(granularity(Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 31, 23, 59))).toBe('hour');
  });

  it('falls back to daily buckets once the hourly rollup has expired', () => {
    expect(granularity(NOW - 91 * DAY_MS, NOW - 84 * DAY_MS)).toBe('day');
  });
});
