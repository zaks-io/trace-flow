import { describe, expect, it } from 'vitest';
import {
  buildAnalystThreadTitle,
  buildHiddenAnalystMessageMetadata,
  buildOpenRouterExtraBody,
  isHiddenAnalystMessageLike,
  isHiddenAnalystProviderMetadata,
} from '../analyst';
import { getTraceFlowToolDefinitions } from '@trace-flow/mcp-core';
import { asSchema } from 'ai';
import { buildAnalystTools } from '../analystTools';

describe('analyst helpers', () => {
  it('exposes exactly the unchanged analyst tool definitions', async () => {
    const definitions = getTraceFlowToolDefinitions('analyst');
    const tools = buildAnalystTools();
    expect(Object.keys(tools)).toEqual(definitions.map((definition) => definition.name));
    expect(Object.keys(tools)).toEqual([
      'list_traces',
      'list_trace_summaries',
      'get_trace',
      'get_trace_spans',
      'get_trace_events',
      'get_usage_summary',
      'list_operation_usage',
      'list_model_usage',
      'describe_agent_analytics',
      'query_agent_analytics',
    ]);
    expect(tools).not.toHaveProperty('list_api_keys');
    for (const definition of definitions) {
      const tool = tools[definition.name];
      expect(tool.title).toBe(definition.title);
      expect(tool.description).toBe(definition.description);
      const schema = await asSchema(tool.inputSchema).jsonSchema;
      expect(schema).toEqual(definition.inputSchema);
      expect(schema.properties).not.toHaveProperty('api_key_ids');
    }
  });

  it('builds compact thread titles', () => {
    expect(buildAnalystThreadTitle('  what happened   yesterday?  ')).toBe(
      'what happened yesterday?',
    );
    expect(buildAnalystThreadTitle('')).toBe('New analyst conversation');
    expect(buildAnalystThreadTitle('x'.repeat(120))).toHaveLength(80);
  });

  it('truncates long Analyst thread ids to 256 chars for OpenRouter sticky sessions', () => {
    expect(buildOpenRouterExtraBody('t'.repeat(300))).toEqual({
      session_id: 't'.repeat(256),
      usage: { include: true },
      cache_control: { type: 'ephemeral', ttl: '1h' },
    });
  });

  it('marks internal Analyst messages as hidden provider metadata', () => {
    const metadata = buildHiddenAnalystMessageMetadata();

    expect(metadata).toEqual({
      providerMetadata: {
        traceFlowAnalyst: {
          hidden: true,
        },
      },
    });
    expect(isHiddenAnalystProviderMetadata(metadata.providerMetadata)).toBe(true);
    expect(isHiddenAnalystProviderMetadata({ traceFlowAnalyst: { hidden: false } })).toBe(false);
  });

  it('hides historical analysis continuation prompts even without persisted metadata', () => {
    expect(
      isHiddenAnalystMessageLike({
        role: 'user',
        text: 'A background Trace Flow data analysis run completed. Use this final composed response to answer the user.',
      }),
    ).toBe(true);
    expect(
      isHiddenAnalystMessageLike({
        role: 'user',
        text: 'Can you explain the latest Pi data analysis run?',
      }),
    ).toBe(false);
  });
});
