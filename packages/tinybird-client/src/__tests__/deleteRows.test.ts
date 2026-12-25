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
  it('queries kind=delete_data, returns active job IDs for the target datasource, and fails closed on unattributed active deletes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        jobs: [
          {
            id: 'job-active',
            kind: 'delete_data',
            status: 'working',
            created_at: '2026-09-16 00:00:01.000000',
            datasource: { name: 'snapshot_rows' },
          },
          {
            id: 'job-unattributed',
            kind: 'delete_data',
            status: 'waiting',
            created_at: '2026-09-16 00:00:00.500000',
            datasource: null,
          },
          {
            id: 'job-other-ds',
            kind: 'delete_data',
            status: 'working',
            created_at: '2026-09-16 00:00:00.250000',
            datasource: { name: 'otel_trace_spans' },
          },
          {
            id: 'job-done',
            kind: 'delete_data',
            status: 'done',
            created_at: '2026-09-16 00:00:00.100000',
            datasource: { name: 'snapshot_rows' },
          },
          {
            id: 'job-error',
            kind: 'delete_data',
            status: 'error',
            created_at: '2026-09-16 00:00:00.050000',
            datasource: { name: 'snapshot_rows' },
          },
          {
            id: 'job-copy',
            kind: 'copy',
            status: 'working',
            created_at: '2026-09-16 00:00:00.010000',
            datasource: { name: 'snapshot_rows' },
          },
        ],
      }),
    );

    const active = await listActiveDeleteJobs({
      ...options,
      datasource: 'snapshot_rows',
      submittedAtMs: Date.parse('2026-09-16T00:00:00Z'),
      deadlineMs: Date.now() + 10_000,
    });
    expect(active).toEqual(['job-active', 'job-unattributed']);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://tinybird.test/v0/jobs?kind=delete_data',
    );
  });

  it('throws on unexpected job status instead of treating the list as clear', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        jobs: [
          {
            id: 'job-mystery',
            kind: 'delete_data',
            status: 'paused',
            created_at: '2026-09-16 00:00:01.000000',
            datasource: { name: 'snapshot_rows' },
          },
        ],
      }),
    );

    await expect(
      listActiveDeleteJobs({
        ...options,
        datasource: 'snapshot_rows',
        submittedAtMs: Date.parse('2026-09-16T00:00:00Z'),
        deadlineMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow('Tinybird deletion status returned an unexpected status');
  });

  it('paginates backwards across full 100-job pages to find displaced active deletes and fails closed when truncated', async () => {
    const submittedAtMs = Date.parse('2026-09-16T00:00:00Z');
    const makeDonePage = (offsetMinutes: number) =>
      Array.from({ length: 100 }, (_, index) => ({
        id: `done-${offsetMinutes}-${index}`,
        kind: 'delete_data',
        status: 'done',
        created_at: new Date(submittedAtMs + (offsetMinutes * 60 - index) * 1_000)
          .toISOString()
          .replace('T', ' ')
          .replace('Z', ''),
        datasource: { name: 'otel_trace_spans' },
      }));

    // Case 1: Page 1 is full and newer than submittedAtMs; page 2 reaches back and finds the hidden active delete
    const fetchPaginated = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ jobs: makeDonePage(20) }))
      .mockResolvedValueOnce(
        Response.json({
          jobs: [
            {
              id: 'job-hidden-active',
              kind: 'delete_data',
              status: 'working',
              created_at: '2026-09-16 00:00:01.000000',
              datasource: { name: 'snapshot_rows' },
            },
          ],
        }),
      );

    const found = await listActiveDeleteJobs({
      ...options,
      datasource: 'snapshot_rows',
      submittedAtMs,
      deadlineMs: Date.now() + 10_000,
    });
    expect(found).toEqual(['job-hidden-active']);
    expect(fetchPaginated).toHaveBeenCalledTimes(2);
    expect(String(fetchPaginated.mock.calls[1]?.[0])).toContain('created_before=');

    // Case 2: All 5 progressively older full pages remain strictly newer than submittedAtMs ->
    // hits the 5-page cap and fails closed instead of returning []
    vi.restoreAllMocks();
    let pageCalls = 0;
    const fetchTruncated = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const pageIndex = pageCalls++;
      return Response.json({ jobs: makeDonePage(30 - pageIndex * 4) });
    });
    await expect(
      listActiveDeleteJobs({
        ...options,
        datasource: 'snapshot_rows',
        submittedAtMs,
        deadlineMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow('did not cover the uncertain submission window');
    expect(fetchTruncated).toHaveBeenCalledTimes(5);

    // Case 3: Non-advancing oldest timestamp across pages also fails closed early
    vi.restoreAllMocks();
    const fetchStalled = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ jobs: makeDonePage(30) }));
    await expect(
      listActiveDeleteJobs({
        ...options,
        datasource: 'snapshot_rows',
        submittedAtMs,
        deadlineMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow('did not cover the uncertain submission window');
    expect(fetchStalled).toHaveBeenCalledTimes(2);
  });

  it('requires a strictly older millisecond on a full page so microsecond timestamps at the cutoff are not skipped', async () => {
    vi.useFakeTimers();
    const submittedAtMs = Date.parse('2026-09-16T00:01:00.000Z');
    vi.setSystemTime(submittedAtMs + 5_000);
    // Cutoff is 2026-09-16T00:00:00.000Z; page 1's oldest job is 900 microseconds AFTER the cutoff
    const page1 = Array.from({ length: 100 }, (_, index) => ({
      id: `done-${index}`,
      kind: 'delete_data',
      status: 'done',
      created_at: index === 99 ? '2026-09-16 00:00:00.000900' : '2026-09-16 00:01:01.000000',
      datasource: { name: 'otel_trace_spans' },
    }));
    const microsecondJob = {
      id: 'job-microsecond-active',
      kind: 'delete_data',
      status: 'working',
      created_at: '2026-09-16 00:00:00.000800',
      datasource: { name: 'snapshot_rows' },
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      const createdBefore = url.searchParams.get('created_before');
      if (createdBefore === null) {
        return Response.json({ jobs: page1 });
      }
      // Honor created_before strictly against microsecond timestamp (00:00:00.000800 < 00:00:00.001Z,
      // but NOT < 00:00:00.000Z), proving the +1ms cursor adjustment is required
      const cursorMs = Date.parse(createdBefore);
      const jobExactMs = Date.parse('2026-09-16T00:00:00.000Z') + 0.8;
      return Response.json({ jobs: jobExactMs < cursorMs ? [microsecondJob] : [] });
    });

    const active = await listActiveDeleteJobs({
      ...options,
      datasource: 'snapshot_rows',
      submittedAtMs,
      deadlineMs: Date.now() + 10_000,
    });
    expect(active).toEqual(['job-microsecond-active']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.get('created_before')).toBe(
      '2026-09-16T00:00:00.001Z',
    );
  });

  it('fails closed on a short page when the submission predates Tinybird 48-hour jobs history', async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse('2026-09-18T02:00:00.000Z');
    vi.setSystemTime(nowMs);
    const submittedAtMs = nowMs - 49 * 60 * 60 * 1_000;

    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      id: `done-recent-${index}`,
      kind: 'delete_data',
      status: 'done',
      created_at: new Date(nowMs - index * 60_000).toISOString().replace('T', ' ').replace('Z', ''),
      datasource: { name: 'otel_trace_spans' },
    }));
    const shortPage = [
      {
        id: 'done-older',
        kind: 'delete_data',
        status: 'done',
        created_at: new Date(nowMs - 47 * 60 * 60 * 1_000)
          .toISOString()
          .replace('T', ' ')
          .replace('Z', ''),
        datasource: { name: 'otel_trace_spans' },
      },
    ];

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ jobs: fullPage }))
      .mockResolvedValueOnce(Response.json({ jobs: shortPage }));

    await expect(
      listActiveDeleteJobs({
        ...options,
        datasource: 'snapshot_rows',
        submittedAtMs,
        deadlineMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow('did not cover the uncertain submission window');
  });
});
