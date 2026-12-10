import { describe, expect, it } from 'vitest';
import { formatBodyForDisplay, mergeSSEEvents, type ParsedSSEEvent } from '../body-format';
import { parseMessagesFromBody, parseResponseBody } from '../message-parsing';

describe('message-parsing for Meta multi-protocol payloads', () => {
  it('parses Meta OpenAI Chat Completions requests and responses', () => {
    const req = parseMessagesFromBody(
      {
        model: 'muse-wonder-1.0',
        messages: [
          { role: 'developer', content: 'Be terse.' },
          { role: 'user', content: 'Hello' },
        ],
      },
      'meta',
    );
    expect(req?.messages.map((m) => [m.role, m.content])).toEqual([
      ['developer', 'Be terse.'],
      ['user', 'Hello'],
    ]);

    const res = parseResponseBody(
      {
        choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' } }],
      },
      'meta',
    );
    expect(res?.messages[0]?.content).toBe('Hi!');
  });

  it('parses Meta Anthropic Messages requests and responses', () => {
    const req = parseMessagesFromBody(
      {
        model: 'muse-wonder-1.0',
        system: 'You are Muse.',
        messages: [
          {
            role: 'user',
            content: [{ type: 'tool_result', content: 'ok' }],
          },
        ],
      },
      'meta',
    );
    expect(req?.messages.map((m) => [m.role, m.content])).toEqual([
      ['system', 'You are Muse.'],
      ['tool_result', 'ok'],
    ]);

    const res = parseResponseBody(
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
      },
      'meta',
    );
    expect(res?.messages[0]?.content).toBe('Done.');

    // Malformed captured 400 body with null system array element must not throw during render.
    const malformedSystem = parseMessagesFromBody(
      {
        system: [null, { type: 'text', text: 'Valid rule' }],
        messages: [{ role: 'user', content: 'hi' }],
      },
      'meta',
    );
    expect(malformedSystem?.messages.map((m) => [m.role, m.content])).toEqual([
      ['system', 'Valid rule'],
      ['user', 'hi'],
    ]);

    const nullOnlySystem = parseMessagesFromBody(
      {
        system: [null],
        messages: [{ role: 'user', content: 'hi' }],
      },
      'meta',
    );
    expect(nullOnlySystem?.messages.map((m) => [m.role, m.content])).toEqual([['user', 'hi']]);
  });

  it('parses Meta OpenAI Responses API requests and responses', () => {
    const req = parseMessagesFromBody(
      {
        model: 'muse-wonder-1.0',
        instructions: 'Answer concisely.',
        input: 'What is 2+2?',
      },
      'meta',
    );
    expect(req?.messages.map((m) => [m.role, m.content])).toEqual([
      ['system', 'Answer concisely.'],
      ['user', 'What is 2+2?'],
    ]);

    const res = parseResponseBody(
      {
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '4' }],
          },
        ],
      },
      'meta',
    );
    expect(res?.messages[0]?.content).toBe('4');
  });

  it('extracts input_text and input_image content blocks in Responses API arrays', () => {
    const req = parseMessagesFromBody(
      {
        model: 'muse-wonder-1.0',
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Inspect this diagram' },
              { type: 'input_image', image_url: 'https://example.com/diagram.png' },
            ],
          },
        ],
      },
      'meta',
    );
    expect(req?.messages).toHaveLength(1);
    expect(req?.messages[0]?.content).toBe('Inspect this diagram\n[Image]');
    expect(req?.messages[0]?.isImage).toBe(true);
    expect(req?.messages[0]?.estimatedTokens).toBeGreaterThan(0);
  });

  it('renders merged Meta Responses SSE streams through parseResponseBody', () => {
    const rawSse = [
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_meta_1","object":"response","created_at":1796860000,"model":"muse-wonder-1.0","status":"in_progress"}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"Hello "}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"from Muse!"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_meta_1","object":"response","created_at":1796860000,"model":"muse-wonder-1.0","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello from Muse!"}]}],"usage":{"input_tokens":120,"output_tokens":18,"total_tokens":138}}}',
      '',
      '',
    ].join('\n');

    const formatted = formatBodyForDisplay(rawSse);
    expect(formatted?.format).toBe('sse');
    const merged = mergeSSEEvents(formatted!.content as ParsedSSEEvent[]);
    const parsed = parseResponseBody(merged, 'meta');
    expect(parsed?.messages).toHaveLength(1);
    expect(parsed?.messages[0]?.role).toBe('assistant');
    expect(parsed?.messages[0]?.content).toBe('Hello from Muse!');
    expect(parsed?.messages[0]?.estimatedTokens).toBeGreaterThan(0);

    // Multi-message Responses SSE streams must preserve separate message items just like JSON.
    const multiSse = [
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"First"}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":1,"content_index":0,"delta":"Second"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_meta_2","status":"completed"}}',
      '',
      '',
    ].join('\n');
    const multiFormatted = formatBodyForDisplay(multiSse);
    const multiParsed = parseResponseBody(
      mergeSSEEvents(multiFormatted!.content as ParsedSSEEvent[]),
      'meta',
    );
    expect(multiParsed?.messages.map((m) => m.content)).toEqual(['First', 'Second']);
  });

  it('renders refusal-only Responses replies in both JSON and SSE formats', () => {
    const jsonRefusal = parseResponseBody(
      {
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'refusal', refusal: 'I cannot assist with that.' }],
          },
        ],
      },
      'meta',
    );
    expect(jsonRefusal?.messages).toHaveLength(1);
    expect(jsonRefusal?.messages[0]?.content).toBe('I cannot assist with that.');
    expect(jsonRefusal?.messages[0]?.estimatedTokens).toBeGreaterThan(0);

    const sseRefusal = [
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_ref_json","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"refusal","refusal":"Refused by policy."}]}]}}',
      '',
      '',
    ].join('\n');
    const formatted = formatBodyForDisplay(sseRefusal);
    const parsed = parseResponseBody(
      mergeSSEEvents(formatted!.content as ParsedSSEEvent[]),
      'meta',
    );
    expect(parsed?.messages).toHaveLength(1);
    expect(parsed?.messages[0]?.content).toBe('Refused by policy.');
  });
});
