import { afterEach, describe, expect, it, vi } from 'vitest';
import { listActiveDeleteJobs, startDeleteRows, waitForDeleteRows } from '../deleteRows';

const options = {
  baseUrl: 'https://tinybird.test',
  token: 'admin',
  datasource: 'snapshot_rows',
  condition: "OrgId = 'org'",
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startDeleteRows', () => {
  it('retries a rejected delete after Tinybird Retry-After and returns the accepted job', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T00:00:00Z'));
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(Response.json({ job_id: 'job-1' }));

    const result = startDeleteRows({ ...options, deadlineMs: Date.now() + 10_000 });
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(result).resolves.toBe('job-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    new Headers({ 'Retry-After': 'Wed, 16 Sep 2026 00:00:02 GMT' }),
    new Headers({ 'Retry-After': 'Tue, 15 Sep 2026 00:00:00 GMT', 'X-RateLimit-Reset': '2' }),
  ])('respects usable date or fallback delays', async (headers) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T00:00:00Z'));
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429, headers }))
      .mockResolvedValueOnce(Response.json({ job_id: 'job-1' }));

    const result = startDeleteRows(options);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('job-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects a stale retry date without a usable fallback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T00:00:00Z'));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: { 'Retry-After': 'Tue, 15 Sep 2026 00:00:00 GMT' },
      }),
    );

    await expect(startDeleteRows(options)).rejects.toThrow('HTTP 429 without a valid retry delay');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('fails loud when the retry delay would exceed the caller deadline', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
    );

    await expect(startDeleteRows({ ...options, deadlineMs: Date.now() + 1_000 })).rejects.toThrow(
      'remained rate limited before its deadline',
    );
  });

  it.each([new Headers(), new Headers({ 'Retry-After': '', 'X-RateLimit-Reset': '' })])(
    'fails loud when Tinybird omits valid retry headers',
    async (headers) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, { status: 429, headers }),
      );

      await expect(startDeleteRows(options)).rejects.toThrow(
        'HTTP 429 without a valid retry delay',
      );
    },
  );

  it('does not retry a definitive delete rejection', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 403 }));

    await expect(startDeleteRows(options)).rejects.toThrow(
      'Tinybird row deletion failed: HTTP 403',
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('waitForDeleteRows', () => {
  it('retries rate-limited status reads and still requires a completed job', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T00:00:00Z'));
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'X-RateLimit-Reset': '1' } }),
      )
      .mockResolvedValueOnce(Response.json({ job_id: 'job-1', status: 'done' }));

    const result = waitForDeleteRows(options, 'job-1', Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('continues polling during cancelling and treats error or cancelled as terminal failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T00:00:00Z'));
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ job_id: 'job-1', status: 'cancelling' }))
      .mockResolvedValueOnce(Response.json({ job_id: 'job-1', status: 'cancelled' }));

    const result = waitForDeleteRows(options, 'job-1', Date.now() + 10_000);
    const assertion = expect(result).rejects.toThrow('Tinybird deletion job failed');
    await vi.advanceTimersByTimeAsync(2_000);
    await assertion;
  });

  it.each([undefined, null, '', 'queued', 'unknown'])(
    'distinguishes indeterminate status %j from explicit terminal failures',
    async (status) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        Response.json(status === undefined ? { job_id: 'job-1' } : { job_id: 'job-1', status }),
      );

      await expect(waitForDeleteRows(options, 'job-1', Date.now() + 10_000)).rejects.toThrow(
        'Tinybird deletion status returned an unexpected status',
      );
    },
  );
});

describe('listActiveDeleteJobs', () => {
  it('returns active delete job IDs for the target datasource and fails closed on unattributed active deletes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        jobs: [
          {
            id: 'job-active',
            kind: 'delete',
            status: 'working',
            datasource: { name: 'snapshot_rows' },
          },
          {
            id: 'job-unattributed',
            kind: 'delete',
            status: 'waiting',
            datasource: null,
          },
          {
            id: 'job-other-ds',
            kind: 'delete',
            status: 'working',
            datasource: { name: 'otel_trace_spans' },
          },
          {
            id: 'job-done',
            kind: 'delete',
            status: 'done',
            datasource: { name: 'snapshot_rows' },
          },
          {
            id: 'job-error',
            kind: 'delete',
            status: 'error',
            datasource: { name: 'snapshot_rows' },
          },
          {
            id: 'job-copy',
            kind: 'copy',
            status: 'working',
            datasource: { name: 'snapshot_rows' },
          },
        ],
      }),
    );

    const active = await listActiveDeleteJobs(options, 'snapshot_rows', Date.now() + 10_000);
    expect(active).toEqual(['job-active', 'job-unattributed']);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://tinybird.test/v0/jobs?kind=delete');
  });

  it('throws on unexpected job status instead of treating the list as clear', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        jobs: [
          {
            id: 'job-mystery',
            kind: 'delete',
            status: 'paused',
            datasource: { name: 'snapshot_rows' },
          },
        ],
      }),
    );

    await expect(
      listActiveDeleteJobs(options, 'snapshot_rows', Date.now() + 10_000),
    ).rejects.toThrow('Tinybird deletion status returned an unexpected status');
  });
});
