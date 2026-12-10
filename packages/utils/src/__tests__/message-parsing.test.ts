import { describe, expect, it } from 'vitest';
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
});
