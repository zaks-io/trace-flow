import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../route';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /llms.txt', () => {
  it('serves hosted production URLs with public cache headers in production', async () => {
    vi.stubEnv('APP_BASE_URL', 'https://trace-flow.dev');
    vi.stubEnv('SENTRY_ENVIRONMENT', 'prod');
    vi.stubEnv('NODE_ENV', 'production');

    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300, s-maxage=300');

    const text = await response.text();
    expect(text).toContain('https://trace-flow.dev/agents.md');
    expect(text).toContain('https://trace-flow.dev/docs/quick-start.md');
    expect(text).not.toContain('Non-production deployment:');
  });

  it('uses configured Preview site and gateway URLs without caching', async () => {
    vi.stubEnv('APP_BASE_URL', 'https://preview.trace-flow.dev');
    vi.stubEnv('SENTRY_ENVIRONMENT', 'preview');
    vi.stubEnv('NODE_ENV', 'production');

    const response = await GET();
    expect(response.headers.get('cache-control')).toBe('no-store');

    const text = await response.text();
    expect(text).toContain('https://preview.trace-flow.dev/agents.md');
    expect(text).toContain('https://preview.trace-flow.dev/docs/quick-start.md');
    expect(text).toContain('https://gateway.preview.trace-flow.dev');
  });

  it('uses relative paths instead of an untrusted request origin when unconfigured', async () => {
    vi.stubEnv('APP_BASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_GATEWAY_URL', '');
    vi.stubEnv('SENTRY_ENVIRONMENT', 'development');
    vi.stubEnv('NODE_ENV', 'development');

    const response = await GET();
    expect(response.headers.get('cache-control')).toBe('no-store');

    const text = await response.text();
    expect(text).toContain('[Agent Bootstrap Markdown](/agents.md)');
    expect(text).toContain('[Quick Start](/docs/quick-start.md)');
    expect(text).not.toContain('https://trace-flow.dev');
    expect(text).not.toContain('evil.example');
  });
});
