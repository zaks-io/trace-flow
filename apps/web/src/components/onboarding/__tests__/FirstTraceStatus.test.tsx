// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GettingStarted } from '../GettingStarted';

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});

describe('GettingStarted first-trace status and error recovery', () => {
  it('explains batching wait and triggers manual check-again', async () => {
    const onCheckFirstTrace = vi.fn();
    await act(async () => {
      root.render(
        <GettingStarted
          apiKey="tf_example_key"
          isPreparingApiKey={false}
          apiKeyError={null}
          isWaitingForFirstTrace={false}
          onCheckFirstTrace={onCheckFirstTrace}
        />,
      );
    });

    expect(container.textContent).toContain('up to about a minute');
    expect(container.textContent).toContain('No trace received yet');

    const checkAgain = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Check again',
    );
    expect(checkAgain).toBeDefined();
    expect(checkAgain!.disabled).toBe(false);

    await act(async () => {
      checkAgain!.click();
    });
    expect(onCheckFirstTrace).toHaveBeenCalledTimes(1);
  });

  it('surfaces first-trace read errors with recovery links instead of saying no trace yet', async () => {
    const onCheckFirstTrace = vi.fn();
    await act(async () => {
      root.render(
        <GettingStarted
          apiKey="tf_example_key"
          isPreparingApiKey={false}
          apiKeyError={null}
          isWaitingForFirstTrace={false}
          firstTraceError="HTTP 503: Service Unavailable"
          onCheckFirstTrace={onCheckFirstTrace}
        />,
      );
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('HTTP 503: Service Unavailable');
    expect(container.textContent).not.toContain('No trace received yet');

    const hrefs = [...(alert?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/app/requests');
    expect(hrefs).toContain('/app/traces');
  });

  it('disables Check again while a check is already in flight', async () => {
    await act(async () => {
      root.render(
        <GettingStarted
          apiKey="tf_example_key"
          isPreparingApiKey={false}
          apiKeyError={null}
          isWaitingForFirstTrace={true}
          onCheckFirstTrace={vi.fn()}
        />,
      );
    });

    const checkAgain = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Check again',
    );
    expect(checkAgain?.disabled).toBe(true);
    expect(container.textContent).toContain('Checking for your first traced request...');
  });
});
