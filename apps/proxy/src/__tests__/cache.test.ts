import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getCached, _clearAll } from '../cache';

beforeEach(async () => {
  await _clearAll();
});

describe('getCached', () => {
  it('returns cached value on second access without calling fetcher', async () => {
    const fetcher = vi.fn().mockResolvedValue('hello');

    await getCached('key-2', fetcher);
    const result = await getCached('key-2', fetcher);

    expect(result).toBe('hello');
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('caches null values (e.g. KV key not found)', async () => {
    const fetcher = vi.fn().mockResolvedValue(null);

    const first = await getCached('key-null', fetcher);
    const second = await getCached('key-null', fetcher);

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('L1 expired entries fall through to L2', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn().mockResolvedValue('v1');

      // Use a very short TTL — L1 expires after 1ms but L2 min is 1 second
      await getCached('key-ttl', fetcher, 1);

      // Advance past L1 expiry
      vi.advanceTimersByTime(10);

      // L1 expired, should fall through to L2 which still has the value
      const result = await getCached('key-ttl', fetcher, 1);
      expect(result).toBe('v1');
      // Fetcher should NOT be called again because L2 still has the value
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses different cache entries for different keys', async () => {
    const fetcherA = vi.fn().mockResolvedValue('a');
    const fetcherB = vi.fn().mockResolvedValue('b');

    const resultA = await getCached('key-a', fetcherA);
    const resultB = await getCached('key-b', fetcherB);

    expect(resultA).toBe('a');
    expect(resultB).toBe('b');
  });
});
