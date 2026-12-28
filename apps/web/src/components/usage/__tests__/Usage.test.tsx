// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { expect, it, vi } from 'vitest';
import Usage from '../Usage';

const mocks = vi.hoisted(() => ({
  keys: undefined as unknown[] | undefined,
  create: vi.fn(),
  shown: vi.fn(),
  tinybirdOptions: [] as Array<Record<string, unknown>>,
  tinybirdError: null as Error | null,
  refetch: vi.fn(),
  gettingStartedProps: null as Record<string, unknown> | null,
}));

vi.mock('convex/react', () => ({
  useQuery: (query: FunctionReference<'query'>) =>
    getFunctionName(query) === 'apiKeys:list' ? mocks.keys : { user: {} },
  useAction: () => mocks.create,
  useMutation: () => vi.fn(),
}));
vi.mock('@/hooks/useTinybirdQuery', () => ({
  useTinybirdQuery: (options: Record<string, unknown>) => {
    mocks.tinybirdOptions.push(options);
    return {
      data: mocks.tinybirdError ? null : { data: [] },
      error: mocks.tinybirdError,
      isLoading: false,
      isFetching: false,
      refetch: mocks.refetch,
    };
  },
}));
vi.mock('@/components/onboarding/GettingStarted', () => ({
  GettingStarted: (props: {
    apiKey: string | null;
    firstTraceError?: string | null;
    onCheckFirstTrace?: () => void;
  }) => {
    mocks.shown(Boolean(props.apiKey));
    mocks.gettingStartedProps = props;
    return null;
  },
}));
vi.mock('../UsageAnalytics', () => ({ UsageAnalytics: () => null }));

it('waits for the list of existing keys before starting API setup', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Usage />));
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.keys = [{ _id: 'existing', expiresAt: Date.now() + 60000, permissions: ['ingest'] }];
    await act(async () => root.render(<Usage />));
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.keys = [];
    mocks.create.mockResolvedValue({ id: 'new', key: 'fixture' });
    await act(async () => root.render(<Usage active={false} />));
    expect(mocks.create).not.toHaveBeenCalled();
    await act(async () => root.render(<Usage />));
    expect(mocks.create).toHaveBeenCalledTimes(1);
    mocks.keys = [{ _id: 'new', expiresAt: Date.now() + 60000, permissions: ['ingest'] }];
    await act(async () => root.render(<Usage />));
    await act(async () => root.render(<Usage active={false} />));
    mocks.shown.mockClear();
    await act(async () => root.render(<Usage />));
    expect(mocks.shown).toHaveBeenLastCalledWith(true);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('uses live traces_list polling, refetches on focus, and surfaces check errors to GettingStarted', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.tinybirdOptions = [];
  mocks.tinybirdError = new Error('Pipes API unavailable');
  mocks.refetch.mockReset();
  mocks.keys = [{ _id: 'existing', expiresAt: Date.now() + 60000, permissions: ['ingest'] }];

  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Usage />));

    const lastQuery = mocks.tinybirdOptions.at(-1);
    expect(lastQuery).toMatchObject({
      pipe: 'traces_list',
      params: { limit: 1, after_received_at: 0 },
      pollInterval: 10_000,
      staleTime: 0,
      refetchOnWindowFocus: true,
    });
    expect(mocks.gettingStartedProps?.firstTraceError).toBe('Pipes API unavailable');

    const retry = mocks.gettingStartedProps?.onCheckFirstTrace as (() => void) | undefined;
    expect(retry).toBeTypeOf('function');
    retry?.();
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  } finally {
    mocks.tinybirdError = null;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
