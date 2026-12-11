import { vi } from 'vitest';
import type { DeleteSlotController } from '../agentSnapshotCleanupLib';

export const cleanupTestEnv = {
  TINYBIRD_HOST: 'https://tinybird.test',
  TINYBIRD_AGENT_SNAPSHOT_TOKEN: 'read',
  TINYBIRD_AGENT_SNAPSHOT_CLEANUP_TOKEN: 'admin',
};

export const oldSnapshotPointer = {
  SnapshotDay: '2026-09-10',
  SnapshotGeneration: 10,
  PublishedAt: '2026-09-13 00:00:00.000',
};

export interface MockTransportOptions {
  rowsByOrg?: Record<string, unknown[] | Error>;
  defaultRows?: unknown[];
  failOnDeleteCall?: (callIndex: number, datasource: string, condition: string) => boolean;
  onPipeRequest?: (
    orgId: string,
    init?: RequestInit,
  ) => Promise<Response | undefined> | Response | undefined;
  onDeleteRequest?: (
    callIndex: number,
    datasource: string,
    condition: string,
    helpers: {
      startRemoteJob: () => string;
    },
  ) => Promise<Response | undefined> | Response | undefined;
  onJobStatus?: (
    jobId: string,
    pollCount: number,
  ) => 'waiting' | 'working' | 'cancelling' | 'done' | 'error' | 'cancelled' | Response | undefined;
  onJobsList?: (url: URL) => Promise<Response | undefined> | Response | undefined;
  now?: () => number;
}

export function mockCleanupTransport(
  rowsOrOptions: unknown[] | MockTransportOptions,
  failJob = false,
) {
  const options: MockTransportOptions = Array.isArray(rowsOrOptions)
    ? {
        defaultRows: rowsOrOptions,
        failOnDeleteCall: failJob ? () => true : undefined,
      }
    : rowsOrOptions;

  const deletes: { datasource: string; condition: string }[] = [];
  const pipeParams: URLSearchParams[] = [];
  const requests: string[] = [];
  const jobFailById = new Map<string, boolean>();
  const jobDatasourceById = new Map<string, string>();
  const jobPolls = new Map<string, number>();
  const activeJobIds = new Set<string>();
  let jobs = 0;
  let maxActiveJobs = 0;
  vi.spyOn(Date, 'now').mockImplementation(
    options.now ?? (() => Date.parse('2026-09-13T01:00:00Z')),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/pipes/')) {
        pipeParams.push(url.searchParams);
        const orgId = url.searchParams.get('org_id') ?? '';
        const custom = await options.onPipeRequest?.(orgId, init);
        if (custom !== undefined) {
          return custom;
        }
        const configured =
          options.rowsByOrg && orgId in options.rowsByOrg
            ? options.rowsByOrg[orgId]
            : (options.defaultRows ?? []);
        if (configured instanceof Error) {
          return new Response(configured.message, { status: 500 });
        }
        return Response.json({ data: configured });
      }
      if (url.pathname.endsWith('/delete')) {
        const datasource = url.pathname.split('/')[3]!;
        const condition = new URLSearchParams(String(init?.body)).get('delete_condition')!;
        const callIndex = deletes.length;
        requests.push(`delete:${datasource}`);
        deletes.push({ datasource, condition });
        const startRemoteJob = () => {
          const jobId = `job-${++jobs}`;
          activeJobIds.add(jobId);
          jobDatasourceById.set(jobId, datasource);
          maxActiveJobs = Math.max(maxActiveJobs, activeJobIds.size);
          jobFailById.set(
            jobId,
            options.failOnDeleteCall?.(callIndex, datasource, condition) ?? false,
          );
          return jobId;
        };
        const custom = await options.onDeleteRequest?.(callIndex, datasource, condition, {
          startRemoteJob,
        });
        if (custom !== undefined) {
          return custom;
        }
        const jobId = startRemoteJob();
        return Response.json({ job_id: jobId });
      }
      if (url.pathname === '/v0/jobs') {
        requests.push(`jobs:${url.searchParams.get('kind') ?? ''}`);
        const custom = await options.onJobsList?.(url);
        if (custom !== undefined) {
          return custom;
        }
        return Response.json({
          jobs: Array.from(activeJobIds).map((jobId) => ({
            id: jobId,
            kind: 'delete_data',
            status: 'working',
            created_at: new Date(Date.now()).toISOString().replace('T', ' ').replace('Z', ''),
            datasource: { name: jobDatasourceById.get(jobId) ?? 'agent_snapshot_manifest' },
          })),
        });
      }
      if (url.pathname.includes('/jobs/')) {
        const parts = url.pathname.split('/');
        const jobId = parts[parts.length - 1]!;
        const pollCount = (jobPolls.get(jobId) ?? 0) + 1;
        jobPolls.set(jobId, pollCount);
        requests.push(`status:${jobId}`);
        const custom = options.onJobStatus?.(jobId, pollCount);
        if (custom instanceof Response) {
          if (custom.status === 404) activeJobIds.delete(jobId);
          return custom;
        }
        const status = custom ?? ((jobFailById.get(jobId) ?? false) ? 'error' : 'done');
        if (status === 'done' || status === 'error' || status === 'cancelled') {
          activeJobIds.delete(jobId);
        }
        return Response.json({ job_id: jobId, status });
      }
      throw new Error('Unexpected cleanup request');
    }),
  );
  return {
    deletes,
    pipeParams,
    requests,
    maxActiveJobs: () => maxActiveJobs,
    activeJobCount: () => activeJobIds.size,
    finishRemoteJob: (jobId: string) => {
      activeJobIds.delete(jobId);
    },
  };
}

export function createMemoryDeleteSlot(initial?: {
  jobId?: string;
  owner?: string;
  datasource?: string;
  status?: 'submitting' | 'running' | 'uncertain';
  startedAt?: number;
  leaseExpiresAt?: number;
}) {
  const state: {
    jobId?: string;
    owner?: string;
    datasource?: string;
    status?: 'submitting' | 'running' | 'uncertain';
    startedAt?: number;
    leaseExpiresAt?: number;
  } = { ...initial };
  const events: string[] = [];

  const evaluate = () => {
    if (state.jobId !== undefined) return { kind: 'wait_job' as const, jobId: state.jobId };
    if (state.owner !== undefined) {
      if (state.status === 'uncertain' || (state.leaseExpiresAt ?? 0) <= Date.now()) {
        return {
          kind: 'reconcile' as const,
          expectedOwner: state.owner,
          datasource: state.datasource ?? null,
          startedAt: state.startedAt ?? null,
        };
      }
      return { kind: 'busy' as const };
    }
    return { kind: 'idle' as const };
  };

  const clear = () => {
    state.jobId = undefined;
    state.owner = undefined;
    state.datasource = undefined;
    state.status = undefined;
    state.startedAt = undefined;
    state.leaseExpiresAt = undefined;
  };

  const controller: DeleteSlotController = {
    inspect: async () => evaluate(),
    claim: async ({ owner, datasource, leaseDurationMs }) => {
      const current = evaluate();
      if (current.kind !== 'idle') return current;
      const now = Date.now();
      state.owner = owner;
      state.datasource = datasource;
      state.status = 'submitting';
      state.startedAt = now;
      state.leaseExpiresAt = now + leaseDurationMs;
      state.jobId = undefined;
      events.push(`claim:${datasource}`);
      return { kind: 'claimed' };
    },
    recordJob: async ({ owner, jobId }) => {
      if (state.owner !== owner || state.jobId !== undefined) return false;
      state.jobId = jobId;
      state.status = 'running';
      events.push(`record:${jobId}`);
      return true;
    },
    markUncertain: async ({ owner }) => {
      if (state.owner === owner && state.jobId === undefined) {
        state.status = 'uncertain';
        events.push(`uncertain:${state.datasource ?? ''}`);
      }
    },
    release: async ({ owner, clearJobId, expectedUncertainOwner }) => {
      if (clearJobId !== undefined && state.jobId === clearJobId) {
        events.push(`release:job:${clearJobId}`);
        clear();
      } else if (owner !== undefined && state.owner === owner && state.jobId === undefined) {
        events.push(`release:owner:${owner}`);
        clear();
      } else if (
        expectedUncertainOwner !== undefined &&
        state.owner === expectedUncertainOwner &&
        state.jobId === undefined
      ) {
        events.push(`release:reconciled:${expectedUncertainOwner}`);
        clear();
      }
    },
  };

  return { controller, state, events };
}
