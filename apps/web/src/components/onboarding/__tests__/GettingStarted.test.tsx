// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OnboardingEndpoints } from '@/lib/onboarding-endpoints';
import { GettingStarted } from '../GettingStarted';
import { OnboardingEndpointsProvider } from '../OnboardingEndpointsContext';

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

async function renderGettingStarted(endpoints: OnboardingEndpoints, apiKey: string | null) {
  await act(async () => {
    root.render(
      <OnboardingEndpointsProvider value={endpoints}>
        <GettingStarted
          apiKey={apiKey}
          isPreparingApiKey={false}
          apiKeyError={null}
          isWaitingForFirstTrace={false}
        />
      </OnboardingEndpointsProvider>,
    );
  });
}

describe('GettingStarted onboarding snippets', () => {
  it('uses hosted production URLs and a concrete model with env guards in production', async () => {
    await renderGettingStarted(
      {
        siteUrl: 'https://trace-flow.dev',
        gatewayUrl: 'https://gateway.trace-flow.dev',
        isHostedProduction: true,
      },
      'tf_example_key',
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Read https://trace-flow.dev/agents.md');
    expect(text).toContain('https://gateway.trace-flow.dev');
    expect(text).toContain('OPENAI_MODEL=gpt-4o-mini');
    expect(text).toContain('# export OPENAI_API_KEY="your-openai-key"');
    expect(text).toContain('export OPENAI_MODEL="${OPENAI_MODEL:-gpt-4o-mini}"');
    expect(text).toContain("requireEnv('OPENAI_MODEL')");
    expect(text).toContain('console.log(result.text);');
    expect(text).not.toContain('your-openai-model');
    expect(text).not.toContain('Non-production environment');
  });

  it('uses local or dev deployment URLs directly and never embeds hosted production URLs in non-production', async () => {
    await renderGettingStarted(
      {
        siteUrl: 'http://sandbox.ts.net:3000',
        gatewayUrl: 'http://sandbox.ts.net:8787',
        isHostedProduction: false,
      },
      'tf_local_key',
    );

    const text = container.textContent ?? '';
    expect(text).toContain('http://sandbox.ts.net:3000/agents.md');
    expect(text).toContain("const gatewayUrl = 'http://sandbox.ts.net:8787';");
    expect(text).toContain('TRACE_FLOW_GATEWAY_URL=http://sandbox.ts.net:8787');
    expect(text).toContain('Non-production environment');
    expect(text).not.toContain('gateway.trace-flow.dev');
    expect(text).not.toContain('https://trace-flow.dev');
  });

  it('requires TRACE_FLOW_GATEWAY_URL instead of falling back to production when gateway is unconfigured', async () => {
    await renderGettingStarted(
      {
        siteUrl: 'http://localhost:3000',
        gatewayUrl: null,
        isHostedProduction: false,
      },
      'tf_dev_key',
    );

    const text = container.textContent ?? '';
    expect(text).toContain('http://localhost:3000/agents.md');
    expect(text).toContain("requireEnv('TRACE_FLOW_GATEWAY_URL')");
    expect(text).toContain('NEXT_PUBLIC_GATEWAY_URL');
    expect(text).not.toContain('your-deployment-gateway-url');
    expect(text).not.toContain('export TRACE_FLOW_GATEWAY_URL=');
    expect(text).not.toContain('TRACE_FLOW_GATEWAY_URL=');
    expect(text).not.toContain('gateway.trace-flow.dev');
    expect(text).not.toContain('https://trace-flow.dev');
  });
});
