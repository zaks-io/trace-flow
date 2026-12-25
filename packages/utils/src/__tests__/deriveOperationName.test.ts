import { describe, it, expect } from 'vitest';
import { deriveOperationName } from '../index';

describe('deriveOperationName', () => {
  it.each([
    ['/openai/v1/chat/completions', 'chat'],
    ['/v1/chat/completions?key=value', 'chat'],
    ['/openai/v1/completions', 'text_completion'],
    ['/openai/v1/responses/input_tokens', 'count_tokens'],
    ['/openai/v1/embeddings', 'embeddings'],
    ['/V1/EMBEDDINGS', 'embeddings'],
    ['/anthropic/v1/messages', 'chat'],
    ['/anthropic/v1/messages/count_tokens', 'count_tokens'],
    ['/google/v1beta/models/gemini-pro:generateContent', 'chat'],
    ['/google/v1beta/models/gemini-2.0-flash:streamGenerateContent', 'chat'],
    ['/google/v1beta/models/gemini-2.0-flash:countTokens', 'count_tokens'],
    ['/google/v1beta/models/text-embedding-004:embedContent', 'embeddings'],
    ['/google/v1beta/models/gemini-embedding-001:batchEmbedContents', 'embeddings'],
    ['/typesafe/v1/systemone', 'decision'],
    ['/typesafe/v1/systemone/', 'decision'],
    ['/openrouter/v1/systemone', 'decision'],
    ['/openrouter/alpha/decisions', 'decision'],
    ['/OPENROUTER/ALPHA/DECISIONS?preview=true', 'decision'],
    ['/custom/typesafe/v1/systemone', 'chat'],
    ['/unknown/api/endpoint', 'chat'],
    ['', 'chat'],
  ])('maps %s -> %s', (path, expected) => {
    expect(deriveOperationName(path)).toBe(expected);
  });
});
