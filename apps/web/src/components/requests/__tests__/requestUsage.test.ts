import { describe, expect, it } from 'vitest';
import { GEN_AI, GEN_AI_USAGE, HTTP } from '@trace-flow/otel-conventions';
import { readHttpStatus } from '../requestHttpStatus';
import {
  formatRequestCacheHitRate,
  readCacheHitRate,
  readInputTokens,
  readOutputTokens,
  readTokenBuckets,
  sumKnown,
  readTotalTokens,
} from '../requestUsage';
import { requestAttributes as rows } from './requestFixtures';

describe('request usage', () => {
  it('sums only observed values across live batches, including zero', () => {
    expect(sumKnown(null, null)).toBeNull();
    expect(sumKnown(null, 0)).toBe(0);
    expect(sumKnown(17, null)).toBe(17);
    expect(sumKnown(17, 7)).toBe(24);
  });

  it('reports a one-sided decision count without inventing a second count or a cache rate', () => {
    const inputOnly = { [GEN_AI_USAGE.INPUT_TOKENS]: '0' };
    expect(readTotalTokens(inputOnly)).toEqual({
      value: 0,
      note: 'Output tokens were not recorded.',
    });
    expect(readInputTokens(inputOnly)).toEqual({ value: 0, note: null });
    expect(readOutputTokens(inputOnly).value).toBeNull();
    expect(readCacheHitRate(inputOnly).value).toBeNull();
  });

  it('does not treat cache writes alone as evidence of zero reads', () => {
    const attrs = {
      [GEN_AI_USAGE.INPUT_TOKENS]: '10',
      [GEN_AI_USAGE.CACHE_CREATION_INPUT_TOKENS]: '2',
    };
    expect(readCacheHitRate(attrs).value).toBeNull();
    expect(readCacheHitRate({ ...attrs, [GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS]: '0' }).value).toBe(
      0,
    );
  });

  it('reads a populated row', () => {
    expect(readInputTokens(rows.populated)).toEqual({ value: 1000, note: null });
    expect(readOutputTokens(rows.populated)).toEqual({ value: 300, note: null });
    expect(readTotalTokens(rows.populated)).toEqual({ value: 1300, note: null });
    expect(readCacheHitRate(rows.populated)).toEqual({ value: 75, note: null });
  });

  it('shows a measured zero cache read as 0%', () => {
    const rate = readCacheHitRate(rows.exactZero);
    expect(rate).toEqual({ value: 0, note: null });
    expect(formatRequestCacheHitRate(0)).toBe('0%');
  });

  it('keeps missing usage unknown', () => {
    const missing = { value: null, note: 'No token usage was recorded.' };
    expect(readInputTokens(rows.unknown)).toEqual(missing);
    expect(readOutputTokens(rows.unknown)).toEqual(missing);
    expect(readTotalTokens(rows.unknown)).toEqual(missing);
    expect(readCacheHitRate(rows.unknown)).toEqual(missing);
    expect(readTokenBuckets(rows.unknown)).toBeNull();
  });

  it('keeps a total without inventing the split behind it', () => {
    const note = 'Only a total token count was recorded (17).';
    expect(readTotalTokens(rows.totalOnly)).toEqual({ value: 17, note });
    expect(readInputTokens(rows.totalOnly)).toEqual({ value: null, note });
    expect(readOutputTokens(rows.totalOnly)).toEqual({ value: null, note });
    expect(readCacheHitRate(rows.totalOnly)).toEqual({ value: null, note });
  });

  it('does not measure a cache rate while some tokens have no type', () => {
    const partlyTyped = {
      ...rows.exactZero,
      [GEN_AI_USAGE.TOTAL_TOKENS]: '122',
      [GEN_AI_USAGE.UNCLASSIFIED_TOKENS]: '2',
    };
    expect(readCacheHitRate(partlyTyped).value).toBeNull();
    expect(readInputTokens(partlyTyped)).toEqual({
      value: 100,
      note: 'Some tokens were recorded without a type.',
    });
  });

  it.each([
    [{ [GEN_AI_USAGE.INPUT_TOKENS]: '10' }, 'Cache usage was not recorded.'],
    [
      { [GEN_AI_USAGE.OUTPUT_TOKENS]: '10', [GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS]: '0' },
      'Input tokens were not recorded.',
    ],
    [
      { [GEN_AI_USAGE.INPUT_TOKENS]: '0', [GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS]: '0' },
      'This request had no input tokens.',
    ],
    [
      { [GEN_AI_USAGE.INPUT_TOKENS]: '10', [GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS]: 'n/a' },
      'Cache usage was not recorded.',
    ],
  ])('explains why a cache rate is unavailable', (attrs, note) => {
    expect(readCacheHitRate(attrs)).toEqual({ value: null, note });
  });

  it('does not round a small cache rate down to zero', () => {
    expect(formatRequestCacheHitRate(0.2)).toBe('<1%');
  });

  it('counts reasoning once, following how each provider reports output', () => {
    expect(readTokenBuckets(rows.populated)).toMatchObject({ output: 200, reasoning: 100 });
    expect(readTokenBuckets({ ...rows.populated, [GEN_AI.SYSTEM]: 'google' })).toMatchObject({
      output: 300,
      reasoning: 100,
    });
    expect(readTokenBuckets(rows.totalOnly)).toMatchObject({ input: 0, unclassified: 17 });
  });

  it('leaves a missing or invalid HTTP status unknown', () => {
    expect(readHttpStatus(rows.unpriced)).toBe(429);
    expect(readHttpStatus(rows.exactZero)).toBeNull();
    expect(readHttpStatus({ [HTTP.RESPONSE_STATUS_CODE]: '0' })).toBeNull();
  });
});
