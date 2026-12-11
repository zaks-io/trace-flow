import { describe, expect, it } from 'vitest';
import { scrubUrl } from './index';

describe('scrubUrl', () => {
  it.each([
    ['https://example.test/v1?key=secret', 'https://example.test/v1'],
    ['https://example.test/v1#frag', 'https://example.test/v1'],
    ['https://user:pass@example.test/v1', 'https://example.test/v1'],
    ['https://example.test:8443/v1/a%3Fb%23c@d', 'https://example.test:8443/v1/a%3Fb%23c@d'],
    ['invalid URL?key=secret#frag', 'invalid URL'],
    ['https://user:pass@bad host/v1?key=secret#frag', 'https://bad host/v1'],
    [' https://user:pass@bad host/v1?key=secret#frag', ' https://bad host/v1'],
    ['//user:pass@example.test/v1?key=secret#frag', '//example.test/v1'],
    ['/v1/user@example.test?key=secret#frag', '/v1/user@example.test'],
  ])('scrubs %s', (value, expected) => {
    expect(scrubUrl(value)).toBe(expected);
  });
});
