import { describe, expect, it } from 'vitest';
import { AGENT_METRIC_CONFIG, AGENT_METRIC_KEYS } from '@/components/agents/types';
import { COST_SERIES, costChartConfig, pieChartConfig } from '@/components/usage/types';
import { TOKEN_TYPES, TOKEN_TYPE_SERIES } from '../tokenTypes';

describe('token type series', () => {
  it('colors usage cost series, the cost pie and agent token series the same way', () => {
    expect(COST_SERIES.map((series) => series.type)).toEqual([...TOKEN_TYPES]);
    for (const { dataKey, type } of COST_SERIES) {
      expect(costChartConfig[dataKey]).toEqual(TOKEN_TYPE_SERIES[type]);
    }
    for (const type of TOKEN_TYPES) {
      expect(pieChartConfig[type]).toEqual(TOKEN_TYPE_SERIES[type]);
    }
    const agentTokens = AGENT_METRIC_KEYS.tokens.map((key) => AGENT_METRIC_CONFIG.tokens[key]);
    expect(agentTokens).toEqual(TOKEN_TYPES.map((type) => TOKEN_TYPE_SERIES[type]));
  });
});
