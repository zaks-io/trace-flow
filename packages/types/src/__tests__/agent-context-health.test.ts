import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ATTENTION_THRESHOLD_TOKENS,
  MAX_ATTENTION_THRESHOLD_TOKENS,
  MIN_ATTENTION_THRESHOLD_TOKENS,
} from '../index';

const repoRoot = new URL('../../../../', import.meta.url);
const contextHealthPipePath = new URL('pipes/agent_context_health.pipe', repoRoot);

describe('agent context-health threshold contract', () => {
  it('matches the SQL default and clamp bounds in pipes/agent_context_health.pipe', () => {
    const pipeSql = readFileSync(contextHealthPipePath, 'utf8');
    const match = pipeSql.match(
      /greatest\s*\(\s*(\d+)\s*,\s*least\s*\(\s*\{\{\s*Int64\s*\(\s*attention_threshold_tokens\s*,\s*(\d+)\s*\)\s*\}\}\s*,\s*(\d+)\s*\)\s*\)\s+as\s+attention_threshold_tokens/i,
    );

    expect(match).not.toBeNull();
    const [, sqlMin, sqlDefault, sqlMax] = match!;
    expect(Number(sqlMin)).toBe(MIN_ATTENTION_THRESHOLD_TOKENS);
    expect(Number(sqlDefault)).toBe(DEFAULT_ATTENTION_THRESHOLD_TOKENS);
    expect(Number(sqlMax)).toBe(MAX_ATTENTION_THRESHOLD_TOKENS);
  });
});
