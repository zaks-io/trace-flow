import { describe, it, expect } from 'vitest';
import {
  TRACE_ID_PATTERN,
  buildTimeRangeNs,
  jsonReplacer,
  stripNulls,
  splitPatterns,
  clampAnalyticsLimit,
} from '../tools/shared';

describe('buildTimeRangeNs', () => {
  const ONE_HOUR_NS = 3_600_000_000_000n;

  it('floors fractional hours before converting to bigint', () => {
    const result = buildTimeRangeNs(1.5);
    expect(result.hours).toBe(1);
    const start = BigInt(result.startTimeNs);
    const end = BigInt(result.endTimeNs);
    expect(start).toBeLessThan(end);
    expect(end - start).toBe(ONE_HOUR_NS);
  });

  it('clamps non-positive hours to one hour', () => {
    const result = buildTimeRangeNs(0);
    expect(result.hours).toBe(1);
    const start = BigInt(result.startTimeNs);
    const end = BigInt(result.endTimeNs);
    expect(start).toBeLessThan(end);
    expect(end - start).toBe(ONE_HOUR_NS);
  });

  it('clamps negative hours to one hour', () => {
    const result = buildTimeRangeNs(-5);
    expect(result.hours).toBe(1);
    const start = BigInt(result.startTimeNs);
    const end = BigInt(result.endTimeNs);
    expect(start).toBeLessThan(end);
    expect(end - start).toBe(ONE_HOUR_NS);
  });
});

describe('TRACE_ID_PATTERN', () => {
  it('matches valid 32-character lowercase hex string', () => {
    expect(TRACE_ID_PATTERN.test('abcdef0123456789abcdef0123456789')).toBe(true);
  });

  it('matches valid 32-character uppercase hex string', () => {
    expect(TRACE_ID_PATTERN.test('ABCDEF0123456789ABCDEF0123456789')).toBe(true);
  });

  it('matches valid 32-character mixed case hex string', () => {
    expect(TRACE_ID_PATTERN.test('AbCdEf0123456789aBcDeF0123456789')).toBe(true);
  });

  it('rejects string shorter than 32 characters', () => {
    expect(TRACE_ID_PATTERN.test('abcdef0123456789')).toBe(false);
  });

  it('rejects string longer than 32 characters', () => {
    expect(TRACE_ID_PATTERN.test('abcdef0123456789abcdef0123456789extra')).toBe(false);
  });

  it('rejects non-hex characters', () => {
    expect(TRACE_ID_PATTERN.test('ghijkl0123456789ghijkl0123456789')).toBe(false);
  });

  it('rejects empty string', () => {
    expect(TRACE_ID_PATTERN.test('')).toBe(false);
  });
});

describe('clampAnalyticsLimit', () => {
  it('uses the default when no limit is supplied', () => {
    expect(clampAnalyticsLimit()).toBe(20);
  });

  it('clamps below range to one', () => {
    expect(clampAnalyticsLimit(-10)).toBe(1);
  });

  it('clamps above range to the maximum', () => {
    expect(clampAnalyticsLimit(500)).toBe(100);
  });
});

describe('jsonReplacer', () => {
  it('rounds finite decimals while leaving non-finite, large, integer, and non-number values intact', () => {
    expect(jsonReplacer('k', 0.123456789)).toBe(0.123457);
    expect(jsonReplacer('k', -0.123456789)).toBe(-0.123457);
    expect(jsonReplacer('k', Number.NaN)).toBeNaN();
    expect(jsonReplacer('k', Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(jsonReplacer('k', 1e20)).toBe(1e20);
    expect(jsonReplacer('k', 42)).toBe(42);
    expect(jsonReplacer('k', 0)).toBe(0);
    const obj = { nested: 'value' };
    const arr = [1, 2, 3];
    expect(jsonReplacer('k', 'test')).toBe('test');
    expect(jsonReplacer('k', obj)).toBe(obj);
    expect(jsonReplacer('k', arr)).toBe(arr);
  });
});

describe('stripNulls', () => {
  it('recursively strips null/undefined and collapses emptied containers', () => {
    expect(stripNulls(null)).toBeUndefined();
    expect(stripNulls(undefined)).toBeUndefined();
    expect(stripNulls([])).toBeUndefined();
    expect(stripNulls([null, undefined])).toBeUndefined();
    expect(stripNulls({ a: null, b: undefined })).toBeUndefined();

    expect(stripNulls([1, null, 2, undefined, 3])).toEqual([1, 2, 3]);
    expect(
      stripNulls({
        a: 1,
        b: null,
        c: undefined,
        nested: { keep: 'root', drop: null, deep: { value: 42, empty: undefined } },
      }),
    ).toEqual({
      a: 1,
      nested: { keep: 'root', deep: { value: 42 } },
    });
  });

  it('preserves primitives and non-plain objects', () => {
    expect(stripNulls('test')).toBe('test');
    expect(stripNulls(42)).toBe(42);
    expect(stripNulls(true)).toBe(true);
    const date = new Date('2026-01-01T00:00:00.000Z');
    expect(stripNulls(date)).toBe(date);
  });
});

describe('splitPatterns', () => {
  it('separates exact matches from trailing-star prefixes', () => {
    expect(splitPatterns([])).toEqual({ exact: [], prefixes: [] });
    expect(
      splitPatterns(['gen_ai.request', 'http.*', 'db.query', 'chat *', 'gen_ai.response.*']),
    ).toEqual({
      exact: ['gen_ai.request', 'db.query'],
      prefixes: ['http.', 'chat ', 'gen_ai.response.'],
    });
  });
});
