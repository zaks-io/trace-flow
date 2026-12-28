// @vitest-environment happy-dom

import { Activity, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopyCodeButton } from '../CopyCodeButton';

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', {
    value,
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
  } else {
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
  vi.restoreAllMocks();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});

describe('CopyCodeButton', () => {
  it('only reports Copied after clipboard writeText resolves', async () => {
    let resolveWrite!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    setClipboard({ writeText });

    await act(async () => {
      root.render(<CopyCodeButton code="tf_secret_fixture" />);
    });

    const button = container.querySelector('button')!;
    expect(button.type).toBe('button');

    await act(async () => {
      button.click();
    });

    expect(writeText).toHaveBeenCalledWith('tf_secret_fixture');
    expect(button.textContent).toBe('Copy');

    await act(async () => {
      resolveWrite();
      await Promise.resolve();
    });

    expect(button.textContent).toBe('Copied');
  });

  it('shows accessible manual copy guidance when navigator.clipboard is unavailable on HTTP origins', async () => {
    setClipboard(undefined);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await act(async () => {
      root.render(<CopyCodeButton code="tf_secret_fixture" />);
    });

    const button = container.querySelector('button')!;
    await act(async () => {
      button.click();
    });

    expect(button.textContent).toBe('Copy unavailable');
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain('Select text and press Ctrl/Cmd+C');
    expect(container.textContent).not.toContain('tf_secret_fixture');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it('handles rejected clipboard writes without reporting Copied or logging the value', async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
    setClipboard({ writeText });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await act(async () => {
      root.render(<CopyCodeButton code="tf_secret_fixture" />);
    });

    const button = container.querySelector('button')!;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(button.textContent).toBe('Copy unavailable');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Ctrl/Cmd+C');
    expect(container.textContent).not.toContain('Copied');
    expect(container.textContent).not.toContain('tf_secret_fixture');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('resets Copied feedback when hidden and shown inside React Activity', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    await act(async () => {
      root.render(
        <Activity mode="visible">
          <CopyCodeButton code="tf_secret_fixture" />
        </Activity>,
      );
    });

    await act(async () => {
      container.querySelector('button')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('button')?.textContent).toBe('Copied');

    await act(async () => {
      root.render(
        <Activity mode="hidden">
          <CopyCodeButton code="tf_secret_fixture" />
        </Activity>,
      );
    });

    await act(async () => {
      root.render(
        <Activity mode="visible">
          <CopyCodeButton code="tf_secret_fixture" />
        </Activity>,
      );
    });
    expect(container.querySelector('button')?.textContent).toBe('Copy');
  });
});
