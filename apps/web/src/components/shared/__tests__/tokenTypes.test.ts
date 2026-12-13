import { describe, expect, it } from 'vitest';
import { COST_SERIES, costChartConfig, pieChartConfig } from '@/components/usage/types';
import { TOKEN_TYPES, TOKEN_TYPE_SERIES } from '../tokenTypes';

describe('token type series', () => {
  it('colors usage cost series and the cost pie the same way', () => {
    expect(COST_SERIES.map((series) => series.type)).toEqual([...TOKEN_TYPES]);
    for (const { dataKey, type } of COST_SERIES) {
      expect(costChartConfig[dataKey]).toEqual(TOKEN_TYPE_SERIES[type]);
    }
    for (const type of TOKEN_TYPES) {
      expect(pieChartConfig[type]).toEqual(TOKEN_TYPE_SERIES[type]);
    }
  });
});
