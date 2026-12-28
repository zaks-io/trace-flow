import { describe, expect, it } from 'vitest';
import {
  HOSTED_PRODUCTION_GATEWAY_URL,
  HOSTED_PRODUCTION_SITE_URL,
  resolveOnboardingEndpoints,
  rewriteGatewayDocForDeployment,
} from '../onboarding-endpoints';

describe('resolveOnboardingEndpoints', () => {
  it('resolves hosted production URLs when APP_BASE_URL is production', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'https://trace-flow.dev/',
        NEXT_PUBLIC_PIPES_API_URL: 'https://pipes.trace-flow.dev',
        NEXT_PUBLIC_RAW_API_URL: 'https://raw.trace-flow.dev',
        NEXT_PUBLIC_API_URL: 'https://raw.trace-flow.dev',
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: HOSTED_PRODUCTION_SITE_URL,
      gatewayUrl: HOSTED_PRODUCTION_GATEWAY_URL,
      isHostedProduction: true,
    });
  });

  it('resolves preview URLs without falling back to production', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'https://preview.trace-flow.dev',
        NEXT_PUBLIC_PIPES_API_URL: 'https://pipes.preview.trace-flow.dev',
        NEXT_PUBLIC_RAW_API_URL: 'https://raw.preview.trace-flow.dev',
        NEXT_PUBLIC_API_URL: 'https://raw.preview.trace-flow.dev',
        SENTRY_ENVIRONMENT: 'preview',
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'https://preview.trace-flow.dev',
      gatewayUrl: 'https://gateway.preview.trace-flow.dev',
      isHostedProduction: false,
    });
  });

  it('uses explicit NEXT_PUBLIC_GATEWAY_URL and APP_BASE_URL in self-contained local runs', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'http://sandbox-host.ts.net:3000',
        NEXT_PUBLIC_SITE_URL: 'http://sandbox-host.ts.net:3000',
        NEXT_PUBLIC_GATEWAY_URL: 'http://sandbox-host.ts.net:8787/extra/path',
        NEXT_PUBLIC_API_URL: 'http://sandbox-host.ts.net:8787',
        NEXT_PUBLIC_PIPES_API_URL: 'http://sandbox-host.ts.net:8788',
        NEXT_PUBLIC_RAW_API_URL: 'http://sandbox-host.ts.net:8789',
        NODE_ENV: 'development',
      }),
    ).toEqual({
      siteUrl: 'http://sandbox-host.ts.net:3000',
      gatewayUrl: 'http://sandbox-host.ts.net:8787',
      isHostedProduction: false,
    });
  });

  it('resolves legacy local-stack proxy URL when NEXT_PUBLIC_API_URL differs from raw and pipes', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'http://127.0.0.1:3000',
        NEXT_PUBLIC_API_URL: 'http://127.0.0.1:8787',
        NEXT_PUBLIC_PIPES_API_URL: 'http://127.0.0.1:8788',
        NEXT_PUBLIC_RAW_API_URL: 'http://127.0.0.1:8789',
        NODE_ENV: 'development',
      }),
    ).toEqual({
      siteUrl: 'http://127.0.0.1:3000',
      gatewayUrl: 'http://127.0.0.1:8787',
      isHostedProduction: false,
    });
  });

  it('derives the dev proxy worker origin from dev workers.dev config', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'http://localhost:3000',
        NEXT_PUBLIC_API_URL: 'https://trace-flow-raw-api-dev.isaac-a46.workers.dev',
        NODE_ENV: 'development',
      }),
    ).toEqual({
      siteUrl: 'http://localhost:3000',
      gatewayUrl: 'https://trace-flow-proxy-dev.isaac-a46.workers.dev',
      isHostedProduction: false,
    });
  });

  it('lets explicit NEXT_PUBLIC_SITE_URL override an embedded local APP_BASE_URL on Cloudflare dev Workers', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'http://localhost:3000',
        SENTRY_ENVIRONMENT: 'development',
        NEXT_PUBLIC_SITE_URL: 'https://trace-flow-web-dev.isaac-a46.workers.dev',
        NEXT_PUBLIC_GATEWAY_URL: 'https://trace-flow-proxy-dev.isaac-a46.workers.dev',
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'https://trace-flow-web-dev.isaac-a46.workers.dev',
      gatewayUrl: 'https://trace-flow-proxy-dev.isaac-a46.workers.dev',
      isHostedProduction: false,
    });
  });

  it('derives the dev web site origin on deployed Cloudflare dev Workers when APP_BASE_URL is unset', () => {
    expect(
      resolveOnboardingEndpoints({
        SENTRY_ENVIRONMENT: 'development',
        NEXT_PUBLIC_GATEWAY_URL: 'https://trace-flow-proxy-dev.isaac-a46.workers.dev',
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'https://trace-flow-web-dev.isaac-a46.workers.dev',
      gatewayUrl: 'https://trace-flow-proxy-dev.isaac-a46.workers.dev',
      isHostedProduction: false,
    });
  });

  it('never falls back to hosted production URLs in unconfigured dev or self-hosted environments', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'http://localhost:3000',
        NEXT_PUBLIC_API_URL: 'http://localhost:8788',
        NODE_ENV: 'development',
      }),
    ).toEqual({
      siteUrl: 'http://localhost:3000',
      gatewayUrl: null,
      isHostedProduction: false,
    });

    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'https://observe.example.com',
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'https://observe.example.com',
      gatewayUrl: null,
      isHostedProduction: false,
    });
  });

  it('ignores conflicting build-time hosted production URLs when runtime is Preview, Dev, or local', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'https://preview.trace-flow.dev',
        SENTRY_ENVIRONMENT: 'preview',
        NEXT_PUBLIC_SITE_URL: HOSTED_PRODUCTION_SITE_URL,
        NEXT_PUBLIC_GATEWAY_URL: HOSTED_PRODUCTION_GATEWAY_URL,
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'https://preview.trace-flow.dev',
      gatewayUrl: 'https://gateway.preview.trace-flow.dev',
      isHostedProduction: false,
    });

    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'http://127.0.0.1:8791',
        NEXT_PUBLIC_SITE_URL: HOSTED_PRODUCTION_SITE_URL,
        NEXT_PUBLIC_GATEWAY_URL: HOSTED_PRODUCTION_GATEWAY_URL,
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'http://127.0.0.1:8791',
      gatewayUrl: null,
      isHostedProduction: false,
    });

    expect(
      resolveOnboardingEndpoints({
        SENTRY_ENVIRONMENT: 'development',
        NEXT_PUBLIC_SITE_URL: HOSTED_PRODUCTION_SITE_URL,
        NEXT_PUBLIC_GATEWAY_URL: HOSTED_PRODUCTION_GATEWAY_URL,
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: null,
      gatewayUrl: null,
      isHostedProduction: false,
    });

    expect(
      resolveOnboardingEndpoints({
        NEXT_PUBLIC_SITE_URL: 'https://observe.example.com',
        NEXT_PUBLIC_GATEWAY_URL: HOSTED_PRODUCTION_GATEWAY_URL,
        NODE_ENV: 'production',
      }),
    ).toEqual({
      siteUrl: 'https://observe.example.com',
      gatewayUrl: null,
      isHostedProduction: false,
    });
  });

  it('rejects non-http protocols and embedded credentials in configured URLs', () => {
    expect(
      resolveOnboardingEndpoints({
        APP_BASE_URL: 'javascript:alert(1)',
        NEXT_PUBLIC_GATEWAY_URL: 'https://user:pass@gateway.example.com',
        NODE_ENV: 'development',
      }),
    ).toEqual({
      siteUrl: null,
      gatewayUrl: null,
      isHostedProduction: false,
    });
  });
});

describe('rewriteGatewayDocForDeployment', () => {
  const sampleDoc = [
    '# Quick Start',
    '',
    'Docs: https://trace-flow.dev/app/api-keys',
    '',
    '```javascript',
    'const gatewayUrl = (',
    "  process.env.TRACE_FLOW_GATEWAY_URL?.trim() || 'https://gateway.trace-flow.dev'",
    ").replace(/\\/+$/, '');",
    '```',
    '',
    "url: 'https://gateway.trace-flow.dev/v1/traces'",
  ].join('\n');

  it('returns hosted production docs byte-identical', () => {
    expect(
      rewriteGatewayDocForDeployment(sampleDoc, {
        siteUrl: HOSTED_PRODUCTION_SITE_URL,
        gatewayUrl: HOSTED_PRODUCTION_GATEWAY_URL,
        isHostedProduction: true,
      }),
    ).toBe(sampleDoc);
  });

  it('rewrites gateway and site URLs directly for known non-production deployments', () => {
    const rewritten = rewriteGatewayDocForDeployment(sampleDoc, {
      siteUrl: 'https://preview.trace-flow.dev',
      gatewayUrl: 'https://gateway.preview.trace-flow.dev',
      isHostedProduction: false,
    });

    expect(rewritten).toContain("const gatewayUrl = 'https://gateway.preview.trace-flow.dev';");
    expect(rewritten).toContain("url: 'https://gateway.preview.trace-flow.dev/v1/traces'");
    expect(rewritten).toContain('https://preview.trace-flow.dev/app/api-keys');
    expect(rewritten).not.toContain('gateway.trace-flow.dev');
    expect(rewritten).not.toContain('https://trace-flow.dev');
  });

  it('requires TRACE_FLOW_GATEWAY_URL when non-production gateway is unconfigured', () => {
    const rewritten = rewriteGatewayDocForDeployment(sampleDoc, {
      siteUrl: 'http://localhost:3000',
      gatewayUrl: null,
      isHostedProduction: false,
    });

    expect(rewritten).toContain(
      "const gatewayUrl = requireEnv('TRACE_FLOW_GATEWAY_URL').replace(/\\/+$/, '');",
    );
    expect(rewritten).toContain("url: 'https://your-gateway-origin/v1/traces'");
    expect(rewritten).not.toContain('gateway.trace-flow.dev');

    const unconfiguredBoth = rewriteGatewayDocForDeployment(sampleDoc, {
      siteUrl: null,
      gatewayUrl: null,
      isHostedProduction: false,
    });
    expect(unconfiguredBoth).toContain('https://your-trace-flow-origin/app/api-keys');
    expect(unconfiguredBoth).not.toContain('https://trace-flow.dev');
    expect(unconfiguredBoth).not.toContain('gateway.trace-flow.dev');
  });

  it('does not rewrite a configured gateway URL whose prefix matches the hosted site URL', () => {
    const rewritten = rewriteGatewayDocForDeployment(sampleDoc, {
      siteUrl: 'https://observe.example.com',
      gatewayUrl: 'https://trace-flow.dev.example.org',
      isHostedProduction: false,
    });

    expect(rewritten).toContain("const gatewayUrl = 'https://trace-flow.dev.example.org';");
    expect(rewritten).toContain("url: 'https://trace-flow.dev.example.org/v1/traces'");
    expect(rewritten).toContain('Docs: https://observe.example.com/app/api-keys');
    expect(rewritten).not.toContain('https://observe.example.com.example.org');
  });
});
