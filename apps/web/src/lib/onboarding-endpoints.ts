export type OnboardingEnv = {
  APP_BASE_URL?: string;
  NEXT_PUBLIC_SITE_URL?: string;
  NEXT_PUBLIC_GATEWAY_URL?: string;
  NEXT_PUBLIC_API_URL?: string;
  NEXT_PUBLIC_RAW_API_URL?: string;
  NEXT_PUBLIC_PIPES_API_URL?: string;
  SENTRY_ENVIRONMENT?: string;
  NEXT_PUBLIC_SENTRY_ENVIRONMENT?: string;
  NODE_ENV?: string;
};

export type OnboardingEndpoints = {
  siteUrl: string | null;
  gatewayUrl: string | null;
  isHostedProduction: boolean;
};

export const HOSTED_PRODUCTION_SITE_URL = 'https://trace-flow.dev';
export const HOSTED_PRODUCTION_GATEWAY_URL = 'https://gateway.trace-flow.dev';
const PREVIEW_SITE_URL = 'https://preview.trace-flow.dev';
const PREVIEW_GATEWAY_URL = 'https://gateway.preview.trace-flow.dev';
const PREVIEW_PIPES_URL = 'https://pipes.preview.trace-flow.dev';
const PREVIEW_RAW_URL = 'https://raw.preview.trace-flow.dev';
const PRODUCTION_PIPES_URL = 'https://pipes.trace-flow.dev';
const PRODUCTION_RAW_URL = 'https://raw.trace-flow.dev';

const DEV_WORKER_ORIGIN_RE =
  /^https:\/\/trace-flow-(?:web|proxy|pipes-api|raw-api|api|mcp|agent-ingest)-dev\.([a-z0-9-]+)\.workers\.dev$/i;

function parseHttpOrigin(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLocalHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.ts.net')
  );
}

function isNonProductionOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (
    origin === HOSTED_PRODUCTION_SITE_URL ||
    origin === HOSTED_PRODUCTION_GATEWAY_URL ||
    origin === PRODUCTION_PIPES_URL ||
    origin === PRODUCTION_RAW_URL
  ) {
    return false;
  }
  try {
    const { hostname, protocol } = new URL(origin);
    if (protocol === 'http:') return true;
    if (isLocalHostname(hostname)) return true;
    if (hostname.endsWith('.workers.dev')) return true;
    if (hostname === 'preview.trace-flow.dev' || hostname.endsWith('.preview.trace-flow.dev')) {
      return true;
    }
    return true;
  } catch {
    return true;
  }
}

function deriveDevWorkerOrigin(
  origins: Array<string | null>,
  workerRole: 'proxy' | 'web',
): string | null {
  for (const origin of origins) {
    if (!origin) continue;
    const match = DEV_WORKER_ORIGIN_RE.exec(origin);
    if (match?.[1]) {
      return `https://trace-flow-${workerRole}-dev.${match[1].toLowerCase()}.workers.dev`;
    }
  }
  return null;
}

/**
 * Resolves onboarding site and gateway origins strictly from trusted server or
 * build configuration, never from browser `window.location` or inbound request
 * headers. Non-production environments never silently fall back to hosted
 * production URLs so dev/local keys are not sent to production.
 */
export function resolveOnboardingEndpoints(env: OnboardingEnv): OnboardingEndpoints {
  const appBaseOrigin = parseHttpOrigin(env.APP_BASE_URL);
  const publicSiteOrigin = parseHttpOrigin(env.NEXT_PUBLIC_SITE_URL);
  const explicitGatewayOrigin = parseHttpOrigin(env.NEXT_PUBLIC_GATEWAY_URL);
  const apiOrigin = parseHttpOrigin(env.NEXT_PUBLIC_API_URL);
  const rawOrigin = parseHttpOrigin(env.NEXT_PUBLIC_RAW_API_URL);
  const pipesOrigin = parseHttpOrigin(env.NEXT_PUBLIC_PIPES_API_URL);

  const sentryEnv = (env.SENTRY_ENVIRONMENT ?? env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? '')
    .trim()
    .toLowerCase();
  const isExplicitPreview =
    sentryEnv === 'preview' ||
    appBaseOrigin === PREVIEW_SITE_URL ||
    publicSiteOrigin === PREVIEW_SITE_URL ||
    pipesOrigin === PREVIEW_PIPES_URL ||
    rawOrigin === PREVIEW_RAW_URL;
  const isExplicitDev = sentryEnv === 'development' || sentryEnv === 'dev';
  const hasNonProdAppBase = isNonProductionOrigin(appBaseOrigin);
  const hasNonProdPublicSite = isNonProductionOrigin(publicSiteOrigin);
  const hasNonProdServiceOrigin =
    isNonProductionOrigin(apiOrigin) ||
    isNonProductionOrigin(rawOrigin) ||
    isNonProductionOrigin(pipesOrigin);
  const rejectHostedProdPublicOverrides =
    isExplicitPreview || isExplicitDev || hasNonProdAppBase || hasNonProdServiceOrigin;
  const rejectHostedProdGatewayOverride = rejectHostedProdPublicOverrides || hasNonProdPublicSite;

  const effectivePublicSiteOrigin =
    rejectHostedProdPublicOverrides && publicSiteOrigin === HOSTED_PRODUCTION_SITE_URL
      ? null
      : publicSiteOrigin;
  const effectiveExplicitGatewayOrigin =
    rejectHostedProdGatewayOverride && explicitGatewayOrigin === HOSTED_PRODUCTION_GATEWAY_URL
      ? null
      : explicitGatewayOrigin;

  const configuredOrigins = [
    appBaseOrigin,
    effectivePublicSiteOrigin,
    effectiveExplicitGatewayOrigin,
    apiOrigin,
    rawOrigin,
    pipesOrigin,
  ];
  const hasNonProdOrigin = configuredOrigins.some((origin) => isNonProductionOrigin(origin));

  const allowProductionDefault =
    env.NODE_ENV === 'production' && !isExplicitPreview && !isExplicitDev && !hasNonProdOrigin;

  let siteUrl = effectivePublicSiteOrigin ?? appBaseOrigin;
  if (!siteUrl) {
    if (isExplicitPreview) {
      siteUrl = PREVIEW_SITE_URL;
    } else if (isExplicitDev) {
      siteUrl = deriveDevWorkerOrigin(
        [effectiveExplicitGatewayOrigin, pipesOrigin, rawOrigin, apiOrigin],
        'web',
      );
    } else if (allowProductionDefault) {
      siteUrl = HOSTED_PRODUCTION_SITE_URL;
    }
  }

  let gatewayUrl = effectiveExplicitGatewayOrigin;
  if (!gatewayUrl) {
    if (siteUrl === HOSTED_PRODUCTION_SITE_URL && !isExplicitPreview && !isExplicitDev) {
      gatewayUrl = HOSTED_PRODUCTION_GATEWAY_URL;
    } else if (isExplicitPreview) {
      gatewayUrl = PREVIEW_GATEWAY_URL;
    } else {
      const devWorkerGateway = deriveDevWorkerOrigin(
        [siteUrl, pipesOrigin, rawOrigin, apiOrigin],
        'proxy',
      );
      if (devWorkerGateway) {
        gatewayUrl = devWorkerGateway;
      } else if (apiOrigin && rawOrigin && apiOrigin !== rawOrigin && apiOrigin !== pipesOrigin) {
        // scripts/dev/local-stack.sh sets NEXT_PUBLIC_API_URL to the local proxy
        // while keeping NEXT_PUBLIC_RAW_API_URL and NEXT_PUBLIC_PIPES_API_URL distinct.
        gatewayUrl = apiOrigin;
      } else if (allowProductionDefault) {
        gatewayUrl = HOSTED_PRODUCTION_GATEWAY_URL;
      }
    }
  }

  return {
    siteUrl,
    gatewayUrl,
    isHostedProduction:
      !isExplicitPreview &&
      !isExplicitDev &&
      !hasNonProdOrigin &&
      siteUrl === HOSTED_PRODUCTION_SITE_URL &&
      gatewayUrl === HOSTED_PRODUCTION_GATEWAY_URL,
  };
}

/**
 * Reads only statically-inlined `NEXT_PUBLIC_*` build variables for client
 * fallback when rendered outside `AppLayout` (for example in unit tests).
 */
export function readClientOnboardingEnv(): OnboardingEnv {
  return {
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
    NEXT_PUBLIC_GATEWAY_URL: process.env.NEXT_PUBLIC_GATEWAY_URL,
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
    NEXT_PUBLIC_RAW_API_URL: process.env.NEXT_PUBLIC_RAW_API_URL,
    NEXT_PUBLIC_PIPES_API_URL: process.env.NEXT_PUBLIC_PIPES_API_URL,
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
    NODE_ENV: process.env.NODE_ENV,
  };
}

function readRuntimeOrInlined(
  key: keyof OnboardingEnv,
  inlinedValue: string | undefined,
): string | undefined {
  const runtimeValue = process.env[key];
  return runtimeValue?.trim() ? runtimeValue : inlinedValue;
}

/**
 * Reads runtime server variables alongside explicit `NEXT_PUBLIC_*` property
 * accesses so Worker runtime vars take precedence while build-time inlined
 * public variables remain available in dynamic Server Components and middleware.
 */
export function readServerOnboardingEnv(): OnboardingEnv {
  const inlined = readClientOnboardingEnv();
  return {
    APP_BASE_URL: process.env.APP_BASE_URL,
    SENTRY_ENVIRONMENT: process.env.SENTRY_ENVIRONMENT,
    NEXT_PUBLIC_SITE_URL: readRuntimeOrInlined(
      'NEXT_PUBLIC_SITE_URL',
      inlined.NEXT_PUBLIC_SITE_URL,
    ),
    NEXT_PUBLIC_GATEWAY_URL: readRuntimeOrInlined(
      'NEXT_PUBLIC_GATEWAY_URL',
      inlined.NEXT_PUBLIC_GATEWAY_URL,
    ),
    NEXT_PUBLIC_API_URL: readRuntimeOrInlined('NEXT_PUBLIC_API_URL', inlined.NEXT_PUBLIC_API_URL),
    NEXT_PUBLIC_RAW_API_URL: readRuntimeOrInlined(
      'NEXT_PUBLIC_RAW_API_URL',
      inlined.NEXT_PUBLIC_RAW_API_URL,
    ),
    NEXT_PUBLIC_PIPES_API_URL: readRuntimeOrInlined(
      'NEXT_PUBLIC_PIPES_API_URL',
      inlined.NEXT_PUBLIC_PIPES_API_URL,
    ),
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: readRuntimeOrInlined(
      'NEXT_PUBLIC_SENTRY_ENVIRONMENT',
      inlined.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
    ),
    NODE_ENV: process.env.NODE_ENV,
  };
}

const GATEWAY_FALLBACK_BLOCK = [
  'const gatewayUrl = (',
  "  process.env.TRACE_FLOW_GATEWAY_URL?.trim() || 'https://gateway.trace-flow.dev'",
  ").replace(/\\/+$/, '');",
].join('\n');

const UNCONFIGURED_GATEWAY_PLACEHOLDER = 'https://your-gateway-origin';
const UNCONFIGURED_SITE_PLACEHOLDER = 'https://your-trace-flow-origin';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GATEWAY_REWRITE_PATTERN = new RegExp(
  `${escapeRegExp(GATEWAY_FALLBACK_BLOCK)}|${escapeRegExp(HOSTED_PRODUCTION_GATEWAY_URL)}|${escapeRegExp(HOSTED_PRODUCTION_SITE_URL)}`,
  'g',
);

/**
 * Rewrites hosted-production gateway/site URLs inside gateway onboarding docs
 * for non-production deployments. Hosted production returns `content` verbatim.
 */
export function rewriteGatewayDocForDeployment(
  content: string,
  endpoints: OnboardingEndpoints,
): string {
  if (endpoints.isHostedProduction) return content;

  const notice = endpoints.gatewayUrl
    ? `> Non-production Trace Flow deployment: examples below target \`${endpoints.gatewayUrl}\` so keys and test traffic do not go to hosted production.`
    : '> Non-production Trace Flow deployment without a configured gateway origin: export `TRACE_FLOW_GATEWAY_URL` (and replace `https://your-gateway-origin` in static URL examples) with your deployment gateway origin, or configure `NEXT_PUBLIC_GATEWAY_URL`, so keys and test traffic do not go to hosted production.';

  const gatewayBlockReplacement = endpoints.gatewayUrl
    ? `const gatewayUrl = '${endpoints.gatewayUrl}';`
    : "const gatewayUrl = requireEnv('TRACE_FLOW_GATEWAY_URL').replace(/\\/+$/, '');";
  const targetGatewayUrl = endpoints.gatewayUrl ?? UNCONFIGURED_GATEWAY_PLACEHOLDER;
  const targetSiteUrl = endpoints.siteUrl ?? UNCONFIGURED_SITE_PLACEHOLDER;

  const rewritten = content.replace(GATEWAY_REWRITE_PATTERN, (match) => {
    if (match === GATEWAY_FALLBACK_BLOCK) return gatewayBlockReplacement;
    if (match === HOSTED_PRODUCTION_GATEWAY_URL) return targetGatewayUrl;
    return targetSiteUrl;
  });

  const headingMatch = /^# [^\n]+\n/.exec(rewritten);
  if (headingMatch) {
    const end = headingMatch[0].length;
    return `${rewritten.slice(0, end)}\n${notice}\n${rewritten.slice(end)}`;
  }
  return `${notice}\n\n${rewritten}`;
}
