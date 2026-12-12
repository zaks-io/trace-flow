import { describe, it, expect } from 'vitest';
import { extractProviderFromUrl } from '../index';

describe('extractProviderFromUrl', () => {
  it.each([
    ['https://api.openai.com/v1/chat/completions', 'openai'],
    ['https://API.OpenAI.COM/v1', 'openai'],
    ['https://api.anthropic.com/v1/messages', 'anthropic'],
    ['https://openrouter.ai/api/v1/chat/completions', 'openrouter'],
    ['https://api.typesafe.ai/v1/systemone', 'typesafe'],
    ['https://api.typesafe.ai.example.com/v1/systemone', 'api.typesafe.ai.example.com'],
    ['https://api.meta.ai/v1/responses', 'meta'],
    ['https://API.META.AI/v1/chat/completions', 'meta'],
    ['https://api.meta.ai.example.com/v1/responses', 'api.meta.ai.example.com'],
    ['https://generativelanguage.googleapis.com/v1/models', 'google'],
    ['https://api.mistral.ai/v1/chat/completions', 'mistral'],
    ['https://api.cohere.ai/v1/generate', 'cohere'],
    ['https://api.perplexity.ai/chat/completions', 'perplexity'],
    ['https://custom-llm.io/v1/chat', 'custom-llm.io'],
    ['not-a-url', 'unknown'],
    ['', 'unknown'],
    ['://', 'unknown'],
  ])('maps %s -> %s', (url, expected) => {
    expect(extractProviderFromUrl(url)).toBe(expected);
  });
});
