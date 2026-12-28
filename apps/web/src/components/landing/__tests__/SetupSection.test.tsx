// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeExample } from '../CodeExample';
import { SetupSection } from '../SetupSection';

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

describe('Landing API setup examples', () => {
  it('renders runnable cURL JSON with safe model fallback quoting', async () => {
    await act(async () => {
      root.render(<CodeExample />);
    });

    const curlButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'cURL',
    );
    expect(curlButton).toBeDefined();

    await act(async () => {
      curlButton!.click();
    });

    const blocks = [...container.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block).toContain('"${OPENAI_MODEL:-gpt-4o-mini}"');
      expect(block).toContain(
        '"messages": [{"role": "user", "content": "Say hello from Trace Flow."}]',
      );
      expect(block).not.toContain('[...]');
    }
  });

  it('links API proxy tab users to quick start and API key setup', async () => {
    await act(async () => {
      root.render(<SetupSection />);
    });

    const apiTab = [...container.querySelectorAll('[role="tab"]')].find((el) =>
      el.textContent?.includes('API proxy'),
    ) as HTMLElement | undefined;
    expect(apiTab).toBeDefined();

    await act(async () => {
      apiTab!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      apiTab!.click();
    });

    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/docs/quick-start');
    expect(hrefs).toContain('/app?view=api');
  });

  it('uses the configured non-production gateway in landing cURL and SDK examples', async () => {
    await act(async () => {
      root.render(
        <CodeExample
          gatewayUrl="https://gateway.preview.trace-flow.dev"
          isHostedProduction={false}
        />,
      );
    });

    expect(container.textContent).toContain('https://gateway.preview.trace-flow.dev/openai/v1');
    expect(container.textContent).not.toContain('gateway.trace-flow.dev');

    const curlButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'cURL',
    );
    await act(async () => {
      curlButton!.click();
    });

    expect(container.textContent).toContain(
      'https://gateway.preview.trace-flow.dev/openai/v1/chat/completions',
    );
    expect(container.textContent).not.toContain('gateway.trace-flow.dev');
  });
});
