// @vitest-environment happy-dom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarProvider } from '@/components/ui/sidebar';
import Pricing from '../Pricing';

const upsert = vi.fn();
const row = {
  _id: 'row',
  provider: 'demo',
  model: 'example',
  promptCostPerMillion: 75_001,
  completionCostPerMillion: 1_050_000,
  cacheReadCostPerMillion: 0,
  cacheWriteCostPerMillion: 1,
  cacheWrite1hCostPerMillion: 125_000,
  contextTier: {
    thresholdTokens: 1024,
    promptCostPerMillion: 250_000,
    completionCostPerMillion: 2_000_000,
  },
  updatedAt: 1,
  source: 'default',
};

vi.mock('convex/react', () => ({
  usePreloadedQuery: () => [row, { ...row, _id: 'second', provider: 'other', model: 'second' }],
  useAction: () => undefined,
  useMutation: (ref: Parameters<typeof getFunctionName>[0]) =>
    getFunctionName(ref) === 'billing/modelPricing:upsert' ? upsert : undefined,
}));

let root: Root;
let container: HTMLDivElement;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(async () => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  upsert.mockReset().mockResolvedValue('row');
  const preloadedPricing = {} as ComponentProps<typeof Pricing>['preloadedPricing'];
  await act(async () => {
    root.render(
      <SidebarProvider>
        <Pricing preloadedPricing={preloadedPricing} />
      </SidebarProvider>,
    );
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});

async function click(text: string, index = 0) {
  const button = [...container.querySelectorAll('button')].filter(
    (button) => button.textContent === text,
  )[index];
  if (!button) throw new Error(`Missing button ${text}`);
  await act(async () => button.click());
  return button;
}

function input(name: string) {
  const label = [...container.querySelectorAll('label')].find((el) =>
    el.textContent?.startsWith(name),
  );
  if (!(label?.control instanceof HTMLInputElement)) throw new Error(`Missing input ${name}`);
  return label.control;
}

async function change(field: HTMLInputElement, value: string) {
  // Use the native setter so React observes the same change as a browser input event.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function type(name: string, text: string) {
  const field = input(name);
  await change(field, '');
  for (const key of text) {
    const next = field.value + key;
    await change(field, next);
    expect(field.value).toBe(next);
  }
}

describe('model pricing', () => {
  it('prevents only repeated Enter in the editor and on its openers', async () => {
    const add = await click('Add Pricing');
    const edit = await click('Edit');
    const provider = input('Provider');
    function prevented(target: HTMLElement, key: string, repeat: boolean) {
      const event = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }

    for (const target of [add, edit, provider, ...provider.form!.querySelectorAll('button')]) {
      expect(prevented(target, 'Enter', true)).toBe(true);
      expect(prevented(target, 'Enter', false)).toBe(false);
      for (const key of [' ', 'Tab', 'ArrowLeft', 'a']) {
        expect(prevented(target, key, true)).toBe(false);
      }
    }
    expect(prevented(container.querySelector('select')!, 'Enter', true)).toBe(false);
  });

  it('focuses the current editor and returns to the last row on Cancel', async () => {
    expect(document.activeElement).toBe(document.body);
    await click('Edit');
    expect(document.activeElement).toBe(input('Provider'));
    input('Model').focus();
    await change(input('Model'), 'draft');
    expect(document.activeElement).toBe(input('Model'));

    const second = await click('Edit', 1);
    expect(input('Model').value).toBe('second');
    expect(document.activeElement).toBe(input('Provider'));
    await click('Cancel');
    expect(document.activeElement).toBe(second);
  });

  it('returns to Add Pricing when the edited row is filtered out', async () => {
    const add = await click('Add Pricing');
    await click('Cancel');
    expect(document.activeElement).toBe(add);
    await click('Edit');
    const filter = container.querySelector('select')!;
    await act(async () => {
      filter.value = 'other';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Cancel');
    expect(document.activeElement).toBe(add);
  });

  it('keeps each typed digit in every rate and converts once at submit', async () => {
    const add = await click('Add Pricing');
    expect(document.activeElement).toBe(input('Provider'));
    await type('Provider', 'demo');
    await type('Model', 'new');
    await type('Input Cost', '0.075');
    await type('Output Cost', '1.05');
    await type('Cache Read', '.000001');
    await type('Cache Write', '0.00');
    await type('Reasoning', '1.0500000');
    await click('Create');
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      provider: 'demo',
      model: 'new',
      source: 'manual',
      promptCostPerMillion: 75_000,
      completionCostPerMillion: 1_050_000,
      cacheReadCostPerMillion: 1,
      cacheWriteCostPerMillion: 0,
      reasoningCostPerMillion: 1_050_000,
    });
    expect(container.querySelector('form')).toBeNull();
    expect(document.activeElement).toBe(add);
    expect(container.querySelector('[role=status]')?.textContent).toBe(
      'Pricing created successfully',
    );
  });

  it('rejects blanks in required fields and distinguishes a cleared optional rate from zero', async () => {
    await click('Edit');
    await change(input('Input Cost'), '');
    await click('Update');
    expect(upsert).not.toHaveBeenCalled();
    await type('Input Cost', '0');
    await change(input('Output Cost'), '');
    await click('Update');
    expect(upsert).not.toHaveBeenCalled();
    await type('Output Cost', '0');
    await change(input('Cache Write'), '');
    await click('Update');
    expect(upsert.mock.calls[0]?.[0]).toMatchObject({
      promptCostPerMillion: 0,
      completionCostPerMillion: 0,
      cacheReadCostPerMillion: 0,
      cacheWriteCostPerMillion: undefined,
    });
  });

  it.each([
    ['Input Cost', '   '],
    ['Output Cost', ' $1.05 '],
    ['Input Cost', '1.2abc'],
    ['Output Cost', '-1'],
    ['Cache Read', '.'],
    ['Cache Write', '0.0000001'],
    ['Reasoning', '1e3'],
    ['Input Cost', '9007199254.740992'],
  ])('blocks invalid %s text %s without discarding it', async (name, value) => {
    await click('Edit');
    await change(input(name), value);
    await click('Update');
    expect(upsert).not.toHaveBeenCalled();
    expect(input(name).value).toBe(value);
    expect(container.querySelector('[role=alert]')?.textContent).toMatch(/price|too large/);
    expect(document.activeElement).toBe(container.querySelector('[role=alert]'));
  });

  it('trims pasted rates and treats whitespace alone as an empty optional price', async () => {
    await click('Edit');
    await change(input('Input Cost'), ' 0.075 ');
    await change(input('Cache Read'), ' 0 ');
    await change(input('Cache Write'), ' ');
    await click('Update');
    expect(upsert.mock.calls[0]?.[0]).toMatchObject({
      promptCostPerMillion: 75_000,
      cacheReadCostPerMillion: 0,
      cacheWriteCostPerMillion: undefined,
    });
  });

  it('shows retained rates only for a matching provider and model', async () => {
    await click('Edit');
    expect(container.textContent).toMatch(
      /one-hour cache write rate and long-context rates unchanged/,
    );
    await change(input('Model'), 'new');
    expect(container.textContent).not.toContain('rates unchanged');
    await click('Update');
    expect(upsert.mock.calls[0][0].contextTier).toBeUndefined();
    expect(upsert.mock.calls[0][0].cacheWrite1hCostPerMillion).toBeUndefined();
  });

  it.each(['editor', 'filter'])('handles a pending save with focus in the %s', async (target) => {
    let finishSave!: (id: string) => void;
    upsert.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finishSave = resolve;
      }),
    );
    const edit = await click('Edit', 1);
    const form = input('Input Cost').form!;
    input('Input Cost').focus();
    await click('Update');
    expect(input('Input Cost').readOnly).toBe(true);
    await act(async () => form.requestSubmit());
    expect(upsert).toHaveBeenCalledTimes(1);
    const filter = container.querySelector('select')!;
    if (target === 'filter') filter.focus();
    await act(async () => finishSave('second'));
    expect(container.querySelector('form')).toBeNull();
    expect(document.activeElement).toBe(target === 'filter' ? filter : edit);
    expect(container.querySelector('[role=status]')?.textContent).toBe(
      'Pricing updated successfully',
    );
  });

  it('cancels edits and retries without losing precision or hidden rates', async () => {
    await click('Edit');
    await type('Input Cost', '2.');
    await click('Cancel');
    expect(upsert).not.toHaveBeenCalled();
    await click('Edit');
    expect(input('Input Cost').value).toBe('0.075001');
    expect(input('Cache Write').value).toBe('0.000001');
    expect(input('Reasoning').value).toBe('');
    await type('Output Cost', '2.010');
    upsert.mockRejectedValueOnce(new Error('Save failed'));
    await click('Update');
    expect(container.querySelector('[role=alert]')?.textContent).toBe('Save failed');
    expect(document.activeElement).toBe(container.querySelector('[role=alert]'));
    expect(input('Output Cost').value).toBe('2.010');
    await click('Update');
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1]).toEqual(upsert.mock.calls[0]);
    expect(upsert).toHaveBeenLastCalledWith({
      provider: row.provider,
      model: row.model,
      source: 'manual',
      promptCostPerMillion: 75_001,
      completionCostPerMillion: 2_010_000,
      cacheReadCostPerMillion: 0,
      cacheWriteCostPerMillion: 1,
      cacheWrite1hCostPerMillion: row.cacheWrite1hCostPerMillion,
      contextTier: row.contextTier,
    });
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(container.querySelector('form')).toBeNull();
  });
});
