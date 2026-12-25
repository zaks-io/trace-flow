import { afterEach, describe, it, expect } from 'vitest';
import {
  formatNumber,
  formatCurrency,
  parseTinybirdDate,
  formatBucketTick,
  formatBucketTooltip,
} from '../format';

describe('formatNumber', () => {
  it('abbreviates with K/M/B/T suffixes', () => {
    expect(formatNumber(72_500)).toBe('72.5K');
    expect(formatNumber(9_127_900_000)).toBe('9.1B');
    expect(formatNumber(8_014_100_000)).toBe('8.0B');
    expect(formatNumber(1_500_000_000_000)).toBe('1.5T');
  });

  it('leaves sub-thousand values unabbreviated', () => {
    expect(formatNumber(0)).toBe('0');
    expect(formatNumber(999)).toBe('999');
  });

  it('handles negatives by reapplying the sign', () => {
    expect(formatNumber(-43_500_000)).toBe('-43.5M');
  });

  it('promotes to the next unit instead of rounding to 1000.0', () => {
    expect(formatNumber(999_950)).toBe('1.0M');
    expect(formatNumber(999_950_000)).toBe('1.0B');
    expect(formatNumber(999_950_000_000)).toBe('1.0T');
  });
});

describe('formatCurrency', () => {
  it('returns a dash for null/NaN', () => {
    expect(formatCurrency(null)).toBe('-');
    expect(formatCurrency(NaN)).toBe('-');
  });

  it('keeps high precision for tiny values', () => {
    expect(formatCurrency(0.001)).toBe('$0.0010');
    expect(formatCurrency(0.5)).toBe('$0.500');
  });

  it('keeps full cents in the normal range', () => {
    expect(formatCurrency(123.45)).toBe('$123.45');
  });

  it('abbreviates at scale', () => {
    expect(formatCurrency(6846.96)).toBe('$6.8K');
    expect(formatCurrency(1_234_567)).toBe('$1.2M');
  });

  it('handles negatives by reapplying the sign', () => {
    expect(formatCurrency(-6846.96)).toBe('-$6.8K');
  });

  it('promotes to the next unit instead of rounding to 1000.0', () => {
    expect(formatCurrency(999_950)).toBe('$1.0M');
    expect(formatCurrency(999_950_000)).toBe('$1.0B');
  });
});

describe('parseTinybirdDate', () => {
  // Assert on the absolute epoch, so the result is independent of the runner's local TZ.
  const may30at1amUtc = Date.UTC(2025, 4, 30, 1, 0, 0);

  it('reads a space-separated ClickHouse DateTime as UTC, not local', () => {
    expect(parseTinybirdDate('2025-05-30 01:00:00').getTime()).toBe(may30at1amUtc);
  });

  it('handles the DateTime64 millisecond form', () => {
    expect(parseTinybirdDate('2025-05-30 01:00:00.000').getTime()).toBe(may30at1amUtc);
  });

  it('passes through values that already carry a zone', () => {
    expect(parseTinybirdDate('2025-05-30T01:00:00Z').getTime()).toBe(may30at1amUtc);
    expect(parseTinybirdDate('2025-05-30T01:00:00+00:00').getTime()).toBe(may30at1amUtc);
  });

  it('passes through epoch-millisecond numbers', () => {
    expect(parseTinybirdDate(may30at1amUtc).getTime()).toBe(may30at1amUtc);
  });

  it('returns an invalid Date for garbage, leaving callers to fall back', () => {
    expect(Number.isNaN(parseTinybirdDate('not a date').getTime())).toBe(true);
  });
});

describe('formatBucketTick / formatBucketTooltip', () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('returns the raw value unchanged when the date is unparseable', () => {
    expect(formatBucketTick('not a date', 'day')).toBe('not a date');
    expect(formatBucketTick('not a date', 'hour')).toBe('not a date');
    expect(formatBucketTooltip('not a date', 'month')).toBe('not a date');
  });

  it.each(['America/Los_Angeles', 'UTC', 'Pacific/Auckland'])(
    'names the UTC day and month of a bucket for a viewer in %s',
    (zone) => {
      process.env.TZ = zone;
      const bucket = '2026-12-01 00:00:00';
      expect(formatBucketTick(bucket, 'day')).toBe('Dec 1');
      expect(formatBucketTooltip(bucket, 'day')).toBe('Dec 1, 2026 (UTC)');
      expect(formatBucketTick(bucket, 'month')).toBe('Dec 2026');
      expect(formatBucketTooltip(bucket, 'month')).toBe('December 2026 (UTC)');
    },
  );

  it('shows an hourly bucket as the viewer local instant and names the zone', () => {
    process.env.TZ = 'America/Los_Angeles';
    const bucket = '2026-12-01 01:00:00';
    expect(formatBucketTick(bucket, 'hour')).toMatch(/^Nov 30, 5\sPM$/);
    expect(formatBucketTooltip(bucket, 'hour')).toMatch(/^Nov 30, 2026, 5:00\sPM PST$/);
  });

  it('distinguishes both occurrences of the same local hour when daylight saving ends', () => {
    process.env.TZ = 'America/Los_Angeles';
    expect(formatBucketTick('2026-11-01 08:00:00', 'hour')).toMatch(/1\sAM PDT/);
    expect(formatBucketTick('2026-11-01 09:00:00', 'hour')).toMatch(/1\sAM PST/);
    expect(formatBucketTooltip('2026-11-01 08:00:00', 'hour')).toMatch(/1:00\sAM PDT/);
    expect(formatBucketTooltip('2026-11-01 09:00:00', 'hour')).toMatch(/1:00\sAM PST/);
  });

  it('keeps the minutes of an hourly bucket in a half-hour zone', () => {
    process.env.TZ = 'Asia/Kolkata';
    expect(formatBucketTick('2026-12-01 01:00:00', 'hour')).toMatch(/6:30\sAM/);
    expect(formatBucketTooltip('2026-12-01 01:00:00', 'hour')).toMatch(/6:30\sAM/);
  });
});
