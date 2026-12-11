import { describe, expect, it } from 'vitest';
import { MIN_ATTENTION_THRESHOLD_TOKENS } from '@trace-flow/types';
import {
  DEFAULT_ATTENTION_THRESHOLD_TOKENS,
  MAX_ATTENTION_THRESHOLD_TOKENS,
  resolveAttentionThreshold,
} from '../contextHealth';

describe('context health helpers', () => {
  it('defaults omitted and non-finite attention thresholds to 140k tokens', () => {
    expect(resolveAttentionThreshold(null)).toBe(DEFAULT_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold(undefined)).toBe(DEFAULT_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold('')).toBe(DEFAULT_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold('not-a-number')).toBe(DEFAULT_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold('Infinity')).toBe(DEFAULT_ATTENTION_THRESHOLD_TOKENS);
  });

  it('clamps configured attention thresholds to a positive bounded range', () => {
    expect(resolveAttentionThreshold('0')).toBe(MIN_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold('-10')).toBe(MIN_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold('1')).toBe(MIN_ATTENTION_THRESHOLD_TOKENS);
    expect(resolveAttentionThreshold('100000.9')).toBe(100_000);
    expect(resolveAttentionThreshold(String(MAX_ATTENTION_THRESHOLD_TOKENS))).toBe(
      MAX_ATTENTION_THRESHOLD_TOKENS,
    );
    expect(resolveAttentionThreshold('999999999')).toBe(MAX_ATTENTION_THRESHOLD_TOKENS);
  });
});
