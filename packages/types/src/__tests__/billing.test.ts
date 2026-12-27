import { describe, expect, it } from 'vitest';
import {
  AGENT_VISIBILITY_DAYS,
  LLM_ROLLUP_VISIBILITY_DAYS,
  RETENTION_DAYS,
  hasProFeatures,
} from '../billing';

const DAY_SECONDS = 86_400;
const CLICKHOUSE_DATETIME_MAX_SECONDS = 2 ** 32 - 1;

describe('tier windows', () => {
  it('keeps every cutoff and expiry inside the ClickHouse DateTime range through 2050', () => {
    const today = Date.parse('2026-12-27T00:00:00Z') / 1000;
    const lastIngestion = Date.parse('2050-01-01T00:00:00Z') / 1000;
    for (const windows of [RETENTION_DAYS, LLM_ROLLUP_VISIBILITY_DAYS, AGENT_VISIBILITY_DAYS]) {
      for (const days of Object.values(windows)) {
        expect(today - days * DAY_SECONDS).toBeGreaterThan(0);
        expect(lastIngestion + days * DAY_SECONDS).toBeLessThan(CLICKHOUSE_DATETIME_MAX_SECONDS);
      }
    }
  });
});

describe('unlimited tier', () => {
  it('includes the paid features', () => {
    expect(hasProFeatures('unlimited')).toBe(true);
    expect(hasProFeatures('pro')).toBe(true);
    expect(hasProFeatures('hobby')).toBe(false);
    expect(hasProFeatures(undefined)).toBe(false);
  });
});
