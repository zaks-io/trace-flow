import {
  CLI_PROXY,
  GEN_AI,
  GEN_AI_COST,
  GEN_AI_USAGE,
  HTTP,
  SOURCE_IMPORTED_EXECUTION,
  SOURCE_PROXY,
  TRACE_FLOW,
} from '@trace-flow/otel-conventions';

type Attributes = Record<string, string>;

function importedUsage(counts: Partial<Record<keyof typeof GEN_AI_USAGE, number>>): Attributes {
  const all = {
    TOTAL_TOKENS: 0,
    INPUT_TOKENS: 0,
    INPUT_TOKENS_UNCACHED: 0,
    CACHE_READ_INPUT_TOKENS: 0,
    CACHE_CREATION_INPUT_TOKENS: 0,
    OUTPUT_TOKENS: 0,
    OUTPUT_TOKENS_NON_REASONING: 0,
    REASONING_TOKENS: 0,
    UNCLASSIFIED_TOKENS: 0,
    ...counts,
  };
  return Object.fromEntries(
    Object.entries(all).map(([key, count]) => [
      GEN_AI_USAGE[key as keyof typeof GEN_AI_USAGE],
      String(count),
    ]),
  );
}

/** Stored attributes for the five kinds of request row, shaped as the producers write them. */
export const requestAttributes = {
  populated: {
    [TRACE_FLOW.SOURCE]: SOURCE_PROXY,
    [GEN_AI.SYSTEM]: 'anthropic',
    [GEN_AI.REQUEST_MODEL]: 'claude-test',
    [GEN_AI.RESPONSE_MODEL]: 'claude-test-20261001',
    [HTTP.RESPONSE_STATUS_CODE]: '200',
    [GEN_AI_USAGE.INPUT_TOKENS]: '1000',
    [GEN_AI_USAGE.INPUT_TOKENS_UNCACHED]: '200',
    [GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS]: '750',
    [GEN_AI_USAGE.CACHE_CREATION_INPUT_TOKENS]: '50',
    [GEN_AI_USAGE.OUTPUT_TOKENS]: '300',
    [GEN_AI_USAGE.REASONING_TOKENS]: '100',
    [GEN_AI_COST.INPUT]: '0.001',
    [GEN_AI_COST.OUTPUT]: '0.002',
    [GEN_AI_COST.REASONING]: '0.001',
    [GEN_AI_COST.TOTAL]: '0.004',
  },
  exactZero: {
    [TRACE_FLOW.SOURCE]: SOURCE_IMPORTED_EXECUTION,
    [GEN_AI.SYSTEM]: 'openai',
    [GEN_AI.REQUEST_MODEL]: 'gpt-test',
    [GEN_AI_USAGE.QUALITY]: 'complete',
    ...importedUsage({
      TOTAL_TOKENS: 120,
      INPUT_TOKENS: 100,
      INPUT_TOKENS_UNCACHED: 100,
      OUTPUT_TOKENS: 20,
      OUTPUT_TOKENS_NON_REASONING: 20,
    }),
    [TRACE_FLOW.COST_STATUS]: 'priced',
    [GEN_AI_COST.TOTAL]: '0',
  },
  unknown: {
    [TRACE_FLOW.SOURCE]: SOURCE_IMPORTED_EXECUTION,
    [GEN_AI.SYSTEM]: 'openai',
    [GEN_AI.REQUEST_MODEL]: 'gpt-test',
    [GEN_AI_USAGE.MISSING]: 'true',
  },
  totalOnly: {
    [TRACE_FLOW.SOURCE]: SOURCE_IMPORTED_EXECUTION,
    [GEN_AI.SYSTEM]: 'openai',
    [GEN_AI.REQUEST_MODEL]: 'gpt-test',
    [GEN_AI_USAGE.QUALITY]: 'inconsistent',
    ...importedUsage({ TOTAL_TOKENS: 17, UNCLASSIFIED_TOKENS: 17 }),
    [TRACE_FLOW.COST_STATUS]: 'unpriced',
    [TRACE_FLOW.COST_REASONS]: 'model_unreported',
  },
  unpriced: {
    [TRACE_FLOW.SOURCE]: SOURCE_IMPORTED_EXECUTION,
    [GEN_AI.SYSTEM]: 'openai',
    [GEN_AI.REQUEST_MODEL]: 'gpt-test',
    [CLI_PROXY.REQUEST_MODEL_ALIAS]: 'gpt-test-fast',
    [GEN_AI.RESPONSE_MODEL]: 'gpt-test-2026',
    [HTTP.RESPONSE_STATUS_CODE]: '429',
    [GEN_AI_USAGE.QUALITY]: 'complete',
    ...importedUsage({
      TOTAL_TOKENS: 7,
      INPUT_TOKENS: 5,
      INPUT_TOKENS_UNCACHED: 4,
      CACHE_READ_INPUT_TOKENS: 1,
      OUTPUT_TOKENS: 2,
      OUTPUT_TOKENS_NON_REASONING: 2,
    }),
    [TRACE_FLOW.COST_STATUS]: 'unpriced',
    [TRACE_FLOW.COST_REASONS]: 'model_not_in_catalog',
  },
} satisfies Record<string, Attributes>;
