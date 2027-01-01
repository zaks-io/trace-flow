// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { ModelPill } from '../spans-table/ModelPill';

it('preserves the routed model name and exposes only its text to assistive technology', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(() => root.render(<ModelPill model="openai/gpt-5" provider="openrouter" />));
    expect(container.textContent).toBe('openai/gpt-5');
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    await act(() => root.render(<ModelPill model="google/gemma-3-27b-it" provider="openrouter" />));
    expect(container.textContent).toBe('google/gemma-3-27b-it');
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    for (const provider of ['openrouter', 'groq']) {
      const model = provider + '/other-model';
      await act(() => root.render(<ModelPill model={model} provider={provider} />));
      expect(container.textContent).toBe(model);
      expect(container.querySelector('svg')).toBeNull();
    }
    await act(() => root.render(<ModelPill model="private-model" />));
    expect(container.textContent).toBe('private-model');
    expect(container.querySelector('svg')).toBeNull();
  } finally {
    await act(() => root.unmount());
    environment.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
