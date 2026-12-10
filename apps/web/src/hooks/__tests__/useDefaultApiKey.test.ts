import { describe, expect, it } from 'vitest';
import {
  DEFAULT_API_KEY_NAME,
  formatApiKeyPrefix,
  getPrimaryApiKey,
  isApiKeyActive,
  shouldAutoCreateDefaultApiKeyOnUsage,
  sortApiKeys,
  type ApiKeyLike,
} from '../useDefaultApiKey.shared';

function makeApiKey(overrides: Partial<ApiKeyLike> = {}): ApiKeyLike {
  return {
    _id: 'key-id',
    keyPrefix: 'key-defa',
    expiresAt: Date.now() + 10_000,
    _creationTime: 1,
    ...overrides,
  };
}

describe('sortApiKeys', () => {
  it('sorts named keys ahead of unnamed keys and then by creation time', () => {
    const sorted = sortApiKeys([
      makeApiKey({ keyPrefix: 'unnamed-late', _creationTime: 3 }),
      makeApiKey({ keyPrefix: 'beta', name: 'Beta', _creationTime: 4 }),
      makeApiKey({ keyPrefix: 'alpha', name: 'Alpha', _creationTime: 2 }),
      makeApiKey({ keyPrefix: 'unnamed-early', _creationTime: 1 }),
    ]);

    expect(sorted.map((apiKey) => apiKey.keyPrefix)).toEqual([
      'alpha',
      'beta',
      'unnamed-early',
      'unnamed-late',
    ]);
  });
});

describe('getPrimaryApiKey', () => {
  it('prefers the default key when present', () => {
    const primary = getPrimaryApiKey([
      makeApiKey({ keyPrefix: 'other', name: 'Production', _creationTime: 1 }),
      makeApiKey({ keyPrefix: 'default', name: DEFAULT_API_KEY_NAME, _creationTime: 2 }),
    ]);

    expect(primary?.keyPrefix).toBe('default');
  });

  it('falls back to the first sorted key when no default key exists', () => {
    const primary = getPrimaryApiKey([
      makeApiKey({ keyPrefix: 'second', name: 'Beta', _creationTime: 2 }),
      makeApiKey({ keyPrefix: 'first', name: 'Alpha', _creationTime: 1 }),
    ]);

    expect(primary?.keyPrefix).toBe('first');
  });

  it('ignores an MCP-only key even when it has the default name', () => {
    const primary = getPrimaryApiKey([
      makeApiKey({
        keyPrefix: 'mcp-default',
        name: DEFAULT_API_KEY_NAME,
        permissions: ['mcp:read'],
      }),
      makeApiKey({ keyPrefix: 'ingest-key', name: 'Production', permissions: ['ingest'] }),
    ]);

    expect(primary?.keyPrefix).toBe('ingest-key');
  });

  it('keeps legacy keys without permissions eligible for sending traces', () => {
    const primary = getPrimaryApiKey([
      makeApiKey({ keyPrefix: 'mcp-key', name: 'Agent', permissions: ['mcp:read'] }),
      makeApiKey({ keyPrefix: 'legacy-key', name: 'Production' }),
    ]);

    expect(primary?.keyPrefix).toBe('legacy-key');
  });

  it('selects a default key with both ingest and MCP read access', () => {
    const primary = getPrimaryApiKey([
      makeApiKey({ keyPrefix: 'ingest-key', name: 'Alpha', permissions: ['ingest'] }),
      makeApiKey({
        keyPrefix: 'combined-default',
        name: DEFAULT_API_KEY_NAME,
        permissions: ['ingest', 'mcp:read'],
      }),
    ]);

    expect(primary?.keyPrefix).toBe('combined-default');
  });

  it('returns null when only MCP-only keys are available', () => {
    expect(getPrimaryApiKey([makeApiKey({ permissions: ['mcp:read'] })])).toBeNull();
  });

  it('returns null when there are no keys', () => {
    expect(getPrimaryApiKey([])).toBeNull();
  });

  it('ignores expired keys when selecting a primary key', () => {
    const primary = getPrimaryApiKey([
      makeApiKey({ keyPrefix: 'expired-default', name: DEFAULT_API_KEY_NAME, expiresAt: 1 }),
      makeApiKey({ keyPrefix: 'active-key', name: 'Production', expiresAt: Date.now() + 1_000 }),
    ]);

    expect(primary?.keyPrefix).toBe('active-key');
  });
});

describe('isApiKeyActive', () => {
  it('returns false for expired keys', () => {
    expect(isApiKeyActive(makeApiKey({ expiresAt: 10 }), 20)).toBe(false);
  });

  it('returns true for unexpired keys', () => {
    expect(isApiKeyActive(makeApiKey({ expiresAt: 20 }), 10)).toBe(true);
  });
});

describe('formatApiKeyPrefix', () => {
  it('masks non-empty prefixes and falls back to bullets when empty', () => {
    expect(formatApiKeyPrefix('550e8400')).toBe('550e8400••••••••');
    expect(formatApiKeyPrefix('')).toBe('••••••••');
  });
});

describe('shouldAutoCreateDefaultApiKeyOnUsage', () => {
  it('enables auto-creation only when onboarding is confirmed visible with no traces', () => {
    expect(
      shouldAutoCreateDefaultApiKeyOnUsage({
        hasUser: true,
        onboardingCompleted: false,
        firstTraceResolved: true,
        tinybirdHasTraces: false,
      }),
    ).toBe(true);
  });

  it('disables auto-creation when session is missing, onboarding is complete, trace check is pending, or traces exist', () => {
    expect(
      shouldAutoCreateDefaultApiKeyOnUsage({
        hasUser: false,
        onboardingCompleted: false,
        firstTraceResolved: true,
        tinybirdHasTraces: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoCreateDefaultApiKeyOnUsage({
        hasUser: true,
        onboardingCompleted: true,
        firstTraceResolved: true,
        tinybirdHasTraces: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoCreateDefaultApiKeyOnUsage({
        hasUser: true,
        onboardingCompleted: false,
        firstTraceResolved: false,
        tinybirdHasTraces: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoCreateDefaultApiKeyOnUsage({
        hasUser: true,
        onboardingCompleted: false,
        firstTraceResolved: true,
        tinybirdHasTraces: true,
      }),
    ).toBe(false);
  });
});
