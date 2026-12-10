// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName } from 'convex/server';
import type { Preloaded } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import type { Doc } from '@trace-flow/convex/_generated/dataModel';
import { SidebarProvider } from '@/components/ui/sidebar';
import ApiKeys from '../ApiKeys';

const mocks = vi.hoisted(() => ({
  keys: [] as Array<{
    _id: Doc<'apiKeys'>['_id'];
    _creationTime: number;
    keyPrefix: string;
    permissions?: Array<'ingest' | 'mcp:read'>;
    name?: string;
    expiresAt: number;
  }>,
  update: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
  createdDefaultKey: null as string | null,
  clearCreatedDefaultKey: vi.fn(),
}));

vi.mock('convex/react', () => ({
  usePreloadedQuery: () => mocks.keys,
  useQuery: () => ({ user: { enabled: true } }),
  useAction: (reference: Parameters<typeof getFunctionName>[0]) => {
    const name = getFunctionName(reference);
    if (name === 'apiKeys:createKey') return mocks.create;
    throw new Error(`Unexpected action ${name}`);
  },
  useMutation: (reference: Parameters<typeof getFunctionName>[0]) => {
    const name = getFunctionName(reference);
    if (name === 'apiKeys:update') return mocks.update;
    if (name === 'apiKeys:remove') return mocks.remove;
    throw new Error(`Unexpected mutation ${name}`);
  },
}));

vi.mock('@/hooks/useDefaultApiKey', () => ({
  useDefaultApiKey: () => ({
    primaryApiKey: mocks.keys[0] ?? null,
    createdDefaultKey: mocks.createdDefaultKey,
    createdDefaultKeyId: mocks.createdDefaultKey ? (mocks.keys[0]?._id ?? null) : null,
    clearCreatedDefaultKey: mocks.clearCreatedDefaultKey,
    isCreatingDefaultKey: false,
    defaultKeyError: null,
  }),
}));

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  mocks.update.mockReset().mockResolvedValue(null);
  mocks.create.mockReset().mockResolvedValue({
    id: 'created-key',
    key: '550e8400-e29b-41d4-a716-446655440000',
    keyPrefix: '550e8400',
  });
  mocks.remove.mockReset().mockResolvedValue(null);
  mocks.createdDefaultKey = null;
  mocks.clearCreatedDefaultKey.mockReset();
  mocks.keys = [
    {
      _id: 'test-key' as Doc<'apiKeys'>['_id'],
      _creationTime: Date.now(),
      keyPrefix: 'abcd1234',
      permissions: ['ingest'],
      name: 'Production',
      expiresAt: Date.now() + 90 * 86_400_000,
    },
  ];
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});

async function render() {
  await act(async () => {
    root.render(
      <SidebarProvider>
        <ApiKeys preloadedApiKeys={{} as Preloaded<typeof api.apiKeys.list>} />
      </SidebarProvider>,
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    (element) => element.textContent?.trim() === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

describe('API keys controls', () => {
  it('shows masked prefix for existing keys and displays a newly created key once', async () => {
    await render();
    expect(container.querySelector('tbody')?.textContent).toContain('Production');
    expect(container.querySelector('tbody')?.textContent).toContain('abcd1234••••••••');
    expect(
      [...container.querySelectorAll('button')].some((element) =>
        /sync/i.test(element.textContent ?? ''),
      ),
    ).toBe(false);
    expect(container.textContent).not.toContain('Sync to KV');
    button('Create API Key').focus();
    expect(document.activeElement).toBe(button('Create API Key'));
    expect(button('Delete').disabled).toBe(false);
    await act(async () => button('Edit').click());
    expect(container.querySelector<HTMLInputElement>('#editKeyName')?.value).toBe('Production');
    await act(async () => button('Save').click());
    expect(mocks.update).toHaveBeenCalledWith({
      id: 'test-key',
      name: 'Production',
      expiresAt: mocks.keys[0].expiresAt,
    });
    expect(container.textContent).toContain('API key updated successfully');
  });

  it('keeps key creation available with an empty list and displays the secret once', async () => {
    mocks.keys = [];
    await render();
    expect(container.querySelector('tbody')).toBeNull();
    await act(async () => button('Create API Key').click());
    expect(container.querySelector('#keyName')).not.toBeNull();
    await act(async () => button('Create').click());
    expect(mocks.create).toHaveBeenCalledWith({
      name: undefined,
      permissions: ['ingest'],
      expiresAt: expect.any(Number),
    });
    expect(container.textContent).toContain('API key created successfully');
    expect(container.textContent).toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(container.textContent).toContain('TRACE_FLOW_API_KEY');
    await act(async () => button('I have saved this key').click());
    expect(container.textContent).not.toContain('550e8400-e29b-41d4-a716-446655440000');
  });

  it('shows MCP-only setup instructions instead of ingest env snippets when creating an MCP-only key', async () => {
    await render();
    await act(async () => button('Create API Key').click());

    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    // Uncheck "Send traces" and check "MCP read access"
    await act(async () => {
      checkboxes[0]!.click();
      checkboxes[1]!.click();
    });

    await act(async () => button('Create').click());
    expect(mocks.create).toHaveBeenCalledWith({
      name: undefined,
      permissions: ['mcp:read'],
      expiresAt: expect.any(Number),
    });
    expect(container.textContent).toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(container.textContent).toContain('New MCP API key');
    expect(container.textContent).toContain('Open MCP setup instructions');
    expect(container.textContent).not.toContain('export TRACE_FLOW_API_KEY=');
    expect(container.textContent).not.toContain('OPENAI_API_KEY=');
  });

  it('clears the one-time key display when the newly created or default key is deleted', async () => {
    mocks.create.mockResolvedValue({
      id: 'test-key',
      key: '550e8400-e29b-41d4-a716-446655440000',
      keyPrefix: '550e8400',
    });
    mocks.createdDefaultKey = 'default-auto-secret-key';

    await render();
    await act(async () => button('Create API Key').click());
    await act(async () => button('Create').click());
    expect(container.textContent).toContain('550e8400-e29b-41d4-a716-446655440000');

    // Open delete confirmation for `test-key` and confirm deletion in the portal dialog
    await act(async () => button('Delete').click());
    const deleteButtons = [...document.body.querySelectorAll('button')].filter(
      (element) => element.textContent?.trim() === 'Delete',
    );
    expect(deleteButtons.length).toBeGreaterThanOrEqual(2);
    await act(async () => deleteButtons[deleteButtons.length - 1]!.click());

    expect(mocks.remove).toHaveBeenCalledWith({ id: 'test-key' });
    expect(mocks.clearCreatedDefaultKey).toHaveBeenCalledWith('test-key');
    expect(container.textContent).not.toContain('550e8400-e29b-41d4-a716-446655440000');
  });
});
