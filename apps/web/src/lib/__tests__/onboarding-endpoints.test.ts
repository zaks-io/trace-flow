import { describe, expect, it } from 'vitest';
import {
  HOSTED_PRODUCTION_GATEWAY_URL,
  HOSTED_PRODUCTION_SITE_URL,
  resolveOnboardingEndpoints,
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
