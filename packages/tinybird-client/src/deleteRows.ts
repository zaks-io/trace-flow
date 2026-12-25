import { startTinybirdQuerySpan, recordTinybirdResponse, finishTinybirdQuerySpan } from './tracing';

export interface DeleteRowsOptions {
  baseUrl: string;
  token: string;
  datasource: string;
  condition: string;
  deadlineMs?: number;
}

export interface ListActiveDeleteJobsOptions extends Pick<DeleteRowsOptions, 'baseUrl' | 'token'> {
  datasource: string | null;
  submittedAtMs: number | null;
  deadlineMs: number;
}

const DEFAULT_START_DEADLINE_MS = 30_000;
const TINYBIRD_DELETE_JOB_KIND = 'delete_data';
const TINYBIRD_JOBS_PAGE_LIMIT = 100;
const TINYBIRD_JOBS_HISTORY_WINDOW_MS = 48 * 60 * 60 * 1000;
const CLOCK_SKEW_BUFFER_MS = 60_000;
const MAX_JOBS_LIST_PAGES = 5;

/** The Delete API returns a job receipt, not proof that matching rows have been removed. */
export async function startDeleteRows(options: DeleteRowsOptions): Promise<string> {
  if (!/^[a-zA-Z0-9_]+$/.test(options.datasource)) throw new Error('Invalid delete datasource');
  const span = startTinybirdQuerySpan({ baseUrl: options.baseUrl });
  span.setAttribute('db.operation.name', 'delete');
  span.setAttribute('db.collection.name', options.datasource);
  let succeeded = false;
  try {
    const deadlineMs = options.deadlineMs ?? Date.now() + DEFAULT_START_DEADLINE_MS;
    while (Date.now() < deadlineMs) {
      const response = await fetch(
        new URL(`/v0/datasources/${options.datasource}/delete`, options.baseUrl),
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${options.token}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ delete_condition: options.condition }),
          signal: AbortSignal.timeout(Math.min(30_000, Math.max(1, deadlineMs - Date.now()))),
        },
      );
      recordTinybirdResponse(span, response);
      if (response.status === 429) {
        await waitForRateLimit(response, deadlineMs, 'Tinybird row deletion');
        continue;
      }
      if (!response.ok) throw new Error(`Tinybird row deletion failed: HTTP ${response.status}`);
      const body: { job_id?: unknown } = await response.json();
      if (typeof body.job_id !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(body.job_id)) {
        throw new Error('Tinybird deletion returned no valid job receipt');
      }
      succeeded = true;
      return body.job_id;
    }
    throw new Error('Tinybird row deletion remained rate limited before its deadline');
  } finally {
    finishTinybirdQuerySpan(span, succeeded);
  }
}

export async function waitForDeleteRows(
  options: Pick<DeleteRowsOptions, 'baseUrl' | 'token'>,
  jobId: string,
  deadlineMs: number,
): Promise<void> {
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(jobId)) throw new Error('Invalid Tinybird deletion job');
  while (Date.now() < deadlineMs) {
    const response = await fetch(new URL(`/v0/jobs/${jobId}`, options.baseUrl), {
      headers: { Authorization: `Bearer ${options.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 429) {
      await waitForRateLimit(response, deadlineMs, 'Tinybird deletion status');
      continue;
    }
    if (!response.ok) throw new Error(`Tinybird deletion status failed: HTTP ${response.status}`);
    const body: { job_id?: unknown; status?: unknown } = await response.json();
    if (body.job_id !== jobId) throw new Error('Tinybird deletion job identity mismatch');
    if (body.status === 'done') return;
    if (body.status === 'error' || body.status === 'cancelled') {
      throw new Error('Tinybird deletion job failed');
    }
    if (body.status !== 'waiting' && body.status !== 'working' && body.status !== 'cancelling') {
      throw new Error('Tinybird deletion status returned an unexpected status');
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error('Tinybird deletion has not completed before its deadline');
}

export async function listActiveDeleteJobs(
  options: ListActiveDeleteJobsOptions,
): Promise<string[]> {
  const { datasource, submittedAtMs, deadlineMs } = options;
  if (datasource !== null && !/^[a-zA-Z0-9_]+$/.test(datasource)) {
    throw new Error('Invalid delete datasource');
  }
  const coverageCutoffMs = submittedAtMs !== null ? submittedAtMs - CLOCK_SKEW_BUFFER_MS : null;
  const activeJobIds = new Set<string>();
  let createdBefore: string | null = null;
  let previousOldestCreatedAtMs: number | null = null;
  let coveredSubmissionWindow = false;

  for (let page = 0; page < MAX_JOBS_LIST_PAGES; page++) {
    if (Date.now() >= deadlineMs) {
      throw new Error('Tinybird deletion has not completed before its deadline');
    }
    const jobs = await fetchDeleteJobsPage(options, createdBefore, deadlineMs);
    let pageOldestCreatedAtMs: number | null = null;

    for (const rawJob of jobs) {
      if (!rawJob || typeof rawJob !== 'object') {
        throw new Error('Tinybird deletion jobs list returned invalid job entry');
      }
      const job = rawJob as {
        id?: unknown;
        job_id?: unknown;
        kind?: unknown;
        status?: unknown;
        created_at?: unknown;
        datasource?: { name?: unknown } | null;
      };
      const createdAtMs = parseTinybirdTimestampMs(job.created_at);
      if (createdAtMs !== null) {
        pageOldestCreatedAtMs =
          pageOldestCreatedAtMs === null
            ? createdAtMs
            : Math.min(pageOldestCreatedAtMs, createdAtMs);
      }
      if (job.kind !== undefined && job.kind !== TINYBIRD_DELETE_JOB_KIND) continue;
      const jobDatasource =
        job.datasource && typeof job.datasource.name === 'string' ? job.datasource.name : null;
      if (datasource !== null && jobDatasource !== null && jobDatasource !== datasource) {
        continue;
      }
      if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
        continue;
      }
      if (job.status !== 'waiting' && job.status !== 'working' && job.status !== 'cancelling') {
        throw new Error('Tinybird deletion status returned an unexpected status');
      }
      const jobId =
        typeof job.id === 'string' ? job.id : typeof job.job_id === 'string' ? job.job_id : null;
      if (!jobId || !/^[a-zA-Z0-9-]{1,128}$/.test(jobId)) {
        throw new Error('Tinybird deletion jobs list returned an active job without a valid ID');
      }
      activeJobIds.add(jobId);
    }

    if (jobs.length < TINYBIRD_JOBS_PAGE_LIMIT) {
      coveredSubmissionWindow =
        coverageCutoffMs !== null &&
        coverageCutoffMs > Date.now() - TINYBIRD_JOBS_HISTORY_WINDOW_MS;
      break;
    }
    if (
      coverageCutoffMs !== null &&
      pageOldestCreatedAtMs !== null &&
      pageOldestCreatedAtMs < coverageCutoffMs
    ) {
      coveredSubmissionWindow = true;
      break;
    }
    if (
      coverageCutoffMs === null ||
      pageOldestCreatedAtMs === null ||
      (previousOldestCreatedAtMs !== null && pageOldestCreatedAtMs >= previousOldestCreatedAtMs)
    ) {
      break;
    }
    previousOldestCreatedAtMs = pageOldestCreatedAtMs;
    createdBefore = new Date(pageOldestCreatedAtMs + 1).toISOString();
  }

  if (activeJobIds.size > 0) {
    return Array.from(activeJobIds);
  }
  if (!coveredSubmissionWindow) {
    throw new Error('Tinybird deletion jobs list did not cover the uncertain submission window');
  }
  return [];
}

async function fetchDeleteJobsPage(
  options: Pick<DeleteRowsOptions, 'baseUrl' | 'token'>,
  createdBefore: string | null,
  deadlineMs: number,
): Promise<unknown[]> {
  while (Date.now() < deadlineMs) {
    const url = new URL('/v0/jobs', options.baseUrl);
    url.searchParams.set('kind', TINYBIRD_DELETE_JOB_KIND);
    if (createdBefore !== null) {
      url.searchParams.set('created_before', createdBefore);
    }
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${options.token}` },
      signal: AbortSignal.timeout(Math.min(10_000, Math.max(1, deadlineMs - Date.now()))),
    });
    if (response.status === 429) {
      await waitForRateLimit(response, deadlineMs, 'Tinybird deletion jobs list');
      continue;
    }
    if (!response.ok) {
      throw new Error(`Tinybird deletion jobs list failed: HTTP ${response.status}`);
    }
    const body: { jobs?: unknown } = await response.json();
    if (!Array.isArray(body.jobs)) {
      throw new Error('Tinybird deletion jobs list returned invalid payload');
    }
    return body.jobs as unknown[];
  }
  throw new Error('Tinybird deletion has not completed before its deadline');
}

function parseTinybirdTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  const normalized = trimmed.includes('T')
    ? /(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)
      ? trimmed
      : `${trimmed}Z`
    : `${trimmed.replace(' ', 'T').replace(/Z$/, '')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

async function waitForRateLimit(
  response: Response,
  deadlineMs: number,
  operation: string,
): Promise<void> {
  const delayMs = rateLimitDelayMs(response.headers);
  if (delayMs === null)
    throw new Error(`${operation} failed: HTTP 429 without a valid retry delay`);
  if (Date.now() + delayMs >= deadlineMs) {
    throw new Error(`${operation} remained rate limited before its deadline`);
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function rateLimitDelayMs(headers: Headers): number | null {
  const retryAfter = headers.get('Retry-After');
  if (retryAfter !== null && retryAfter.trim() !== '') {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(100, seconds * 1_000);
    const retryAt = Date.parse(retryAfter);
    const delayMs = retryAt - Date.now();
    if (Number.isFinite(delayMs) && delayMs > 0) return Math.max(100, delayMs);
  }
  const reset = headers.get('X-RateLimit-Reset');
  const resetSeconds = reset === null || reset.trim() === '' ? Number.NaN : Number(reset);
  if (Number.isFinite(resetSeconds) && resetSeconds >= 0) {
    return Math.max(100, resetSeconds * 1_000);
  }
  return null;
}
