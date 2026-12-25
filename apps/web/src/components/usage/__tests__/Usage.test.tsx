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
}));

vi.mock('convex/react', () => ({
  useQuery: (query: FunctionReference<'query'>) =>
    getFunctionName(query) === 'apiKeys:list' ? mocks.keys : { user: {} },
  useAction: () => mocks.create,
  useMutation: () => vi.fn(),
}));
vi.mock('@/hooks/useTinybirdQuery', () => ({
  useTinybirdQuery: () => ({ data: { data: [] }, error: null }),
}));
vi.mock('@/components/onboarding/GettingStarted', () => ({
  GettingStarted: ({ apiKey }: { apiKey: string | null }) => {
    mocks.shown(Boolean(apiKey));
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
