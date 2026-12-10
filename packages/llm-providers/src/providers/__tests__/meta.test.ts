import { describe, expect, it } from 'vitest';
import type { SSEStreamData } from '@trace-flow/types';
import { meta } from '../meta';

describe('meta provider', () => {
  it('normalizes developer role to system in Chat Completions request bodies', () => {
    const messages = meta.parseRequestBody(
      JSON.stringify({
        model: 'muse-spark-1.3',
        messages: [
          { role: 'developer', content: 'Be direct.' },
          { role: 'user', content: 'Hello' },
        ],
      }),
    );

    expect(messages).toEqual([
      { role: 'system', index: 0, contentBlocks: [{ index: 0, type: 'text' }] },
      { role: 'user', index: 1, contentBlocks: [{ index: 0, type: 'text' }] },
    ]);
  });

  it('parses Anthropic Messages request bodies when sent to /meta/v1/messages', () => {
    const messages = meta.parseRequestBody(
      JSON.stringify({
        model: 'muse-wonder-1.0',
        system: 'Be concise.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      }),
    );

    expect(messages).toEqual([
      { role: 'system', index: 0, contentBlocks: [{ index: 0, type: 'text' }] },
      { role: 'user', index: 1, contentBlocks: [{ index: 0, type: 'text' }] },
    ]);
  });

  it('parses image-only Anthropic Messages requests without system as image blocks', () => {
    const body = JSON.stringify({
      model: 'muse-wonder-1.0',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'abc' },
            },
          ],
        },
      ],
    });

    expect(meta.parseRequestBody(body)).toEqual([
      { role: 'user', index: 0, contentBlocks: [{ index: 0, type: 'image' }] },
    ]);
    expect(
      meta.parseRequestBody(body, {
        targetUrl: 'https://api.meta.ai/v1/messages',
        operationName: 'chat',
      }),
    ).toEqual([{ role: 'user', index: 0, contentBlocks: [{ index: 0, type: 'image' }] }]);
  });

  it('parses OpenAI Responses API request bodies sent to /meta/v1/responses', () => {
    const stringInput = meta.parseRequestBody(
      JSON.stringify({
        model: 'muse-wonder-1.0',
        instructions: 'Be brief.',
        input: 'Summarize this.',
      }),
      { targetUrl: 'https://api.meta.ai/v1/responses', operationName: 'chat' },
    );
    expect(stringInput).toEqual([
      { role: 'system', index: 0, contentBlocks: [{ index: 0, type: 'text' }] },
      { role: 'user', index: 1, contentBlocks: [{ index: 0, type: 'text' }] },
    ]);

    const multimodalInput = meta.parseRequestBody(
      JSON.stringify({
        model: 'muse-wonder-1.0',
        input: [
          { role: 'developer', content: 'Follow policy.' },
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Describe this screenshot.' },
              { type: 'input_image', image_url: 'https://example.com/a.png' },
            ],
          },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'lookup_docs',
            arguments: '{"q":"muse"}',
          },
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: 'ok',
          },
        ],
      }),
      { targetUrl: 'https://api.meta.ai/v1/responses', operationName: 'chat' },
    );
    expect(multimodalInput).toEqual([
      { role: 'system', index: 0, contentBlocks: [{ index: 0, type: 'text' }] },
      {
        role: 'user',
        index: 1,
        contentBlocks: [
          { index: 0, type: 'text' },
          { index: 1, type: 'image' },
        ],
      },
      {
        role: 'assistant',
        index: 2,
        contentBlocks: [
          { index: 0, type: 'tool_call', toolUseId: 'call_1', toolName: 'lookup_docs' },
        ],
      },
      {
        role: 'tool',
        index: 3,
        contentBlocks: [{ index: 0, type: 'tool_result', toolResultId: 'call_1' }],
      },
    ]);
  });

  it('keeps promptIncludesCache=true for OpenAI Responses and Chat Completions streams', () => {
    const chatState: SSEStreamData = { messages: [] };
    meta.handleSSEEvent(
      {
        data: JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          model: 'muse-wonder-1.0',
          choices: [{ delta: { content: 'ok' } }],
        }),
      },
      1000,
      chatState,
    );
    meta.handleSSEEvent(
      {
        data: JSON.stringify({
          choices: [{ finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            total_tokens: 1200,
            prompt_tokens_details: { cached_tokens: 400 },
            completion_tokens_details: { reasoning_tokens: 80 },
          },
        }),
      },
      1010,
      chatState,
    );
    meta.handleSSEEvent({ data: '[DONE]' }, 1020, chatState);

    expect(meta.aggregateSSETokens(chatState)).toEqual({
      promptTokens: 1000,
      uncachedInputTokens: 600,
      completionTokens: 200,
      totalTokens: 1200,
      cacheReadTokens: 400,
      reasoningTokens: 80,
    });
    expect(meta.findStreamFailure(chatState)).toBeUndefined();

    const responsesState: SSEStreamData = { messages: [] };
    meta.handleSSEEvent(
      {
        event: 'response.created',
        data: JSON.stringify({
          type: 'response.created',
          response: {
            id: 'resp_1',
            object: 'response',
            model: 'muse-spark-1.3',
            status: 'in_progress',
          },
        }),
      },
      2000,
      responsesState,
    );
    meta.handleSSEEvent(
      {
        event: 'response.completed',
        data: JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_1',
            object: 'response',
            model: 'muse-spark-1.3',
            status: 'completed',
            usage: {
              input_tokens: 500,
              input_tokens_details: { cached_tokens: 200 },
              output_tokens: 120,
              output_tokens_details: { reasoning_tokens: 40 },
              total_tokens: 620,
            },
          },
        }),
      },
      2050,
      responsesState,
    );

    expect(meta.aggregateSSETokens(responsesState)).toEqual({
      promptTokens: 500,
      uncachedInputTokens: 300,
      completionTokens: 120,
      totalTokens: 620,
      cacheReadTokens: 200,
      reasoningTokens: 40,
    });
    expect(meta.findStreamFailure(responsesState)).toBeUndefined();
  });

  it('uses Anthropic cache-additive accounting for /v1/messages responses and streams', () => {
    const body = JSON.stringify({
      id: 'msg_meta_1',
      type: 'message',
      model: 'muse-wonder-1.0',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'done' }],
      usage: {
        input_tokens: 300,
        cache_read_input_tokens: 700,
        output_tokens: 150,
      },
    });
    const ctx = { targetUrl: 'https://api.meta.ai/v1/messages', operationName: 'chat' };
    expect(meta.parseResponseMetadata(body, ctx)).toMatchObject({
      id: 'msg_meta_1',
      model: 'muse-wonder-1.0',
      stopReason: 'end_turn',
    });
    expect(meta.parseResponseTokenUsage(body, ctx)).toEqual({
      promptTokens: 1000,
      uncachedInputTokens: 300,
      completionTokens: 150,
      totalTokens: 1150,
      cacheReadTokens: 700,
    });

    const state: SSEStreamData = { messages: [] };
    meta.handleSSEEvent(
      {
        event: 'message_start',
        data: JSON.stringify({
          message: {
            id: 'msg_meta_2',
            model: 'muse-wonder-1.0',
            usage: { input_tokens: 300, cache_read_input_tokens: 700, output_tokens: 0 },
          },
        }),
      },
      3000,
      state,
    );
    meta.handleSSEEvent(
      {
        event: 'message_delta',
        data: JSON.stringify({
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 150 },
        }),
      },
      3020,
      state,
    );
    meta.handleSSEEvent({ event: 'message_stop', data: '{}' }, 3030, state);

    expect(meta.aggregateSSETokens(state)).toEqual({
      promptTokens: 1000,
      uncachedInputTokens: 300,
      completionTokens: 150,
      totalTokens: 1150,
      cacheReadTokens: 700,
    });
    expect(meta.findStreamFailure(state)).toBeUndefined();
  });

  it('does not misclassify Responses API bodies containing nested output type=message items', () => {
    const body = JSON.stringify({
      id: 'resp_nested_msg',
      object: 'response',
      model: 'muse-wonder-1.0',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hello' }],
        },
      ],
      usage: {
        input_tokens: 400,
        input_tokens_details: { cached_tokens: 150 },
        output_tokens: 50,
        output_tokens_details: { reasoning_tokens: 10 },
        total_tokens: 450,
      },
    });

    // Must route as OpenAI Responses even without ctx.targetUrl (`promptIncludesCache: true`).
    expect(meta.parseResponseTokenUsage(body)).toEqual({
      promptTokens: 400,
      uncachedInputTokens: 250,
      completionTokens: 50,
      totalTokens: 450,
      cacheReadTokens: 150,
      reasoningTokens: 10,
    });
    expect(meta.parseResponseMetadata(body)?.model).toBe('muse-wonder-1.0');
  });
});
