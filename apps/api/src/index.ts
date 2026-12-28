import { sentryRequestPrivacy } from '@trace-flow/utils/sentry-tracing';
import * as Sentry from '@sentry/cloudflare';
import { TRACE_FLOW_PROPAGATION_TARGETS } from '@trace-flow/utils/sentry-tracing';
import { normalizeTraceRequest } from '@trace-flow/utils/ingress-tracing';
import { withNativeTrace } from '@trace-flow/utils/native-tracing';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { axiomConfigFromEnv, createWorkerLogger, type Logger } from '@trace-flow/logging';
import { applySecurityHeaders, sentryTracesSampleRate } from '@trace-flow/utils';
import { readBearerToken, verifyBodyAccessToken } from './body-access-token';
import { authorizeBodyAccess } from './body-authorization';
import { getStoredBodies, isBodyVisible } from './bodies';

interface Env {
  STORAGE: R2Bucket;
  BODIES_LIMITER: RateLimit;
  AXIOM_TOKEN?: string;
  AXIOM_DATASET?: string;
  AXIOM_DOMAIN?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  /** Comma-separated extra browser origins; only scripts/dev/local-stack.sh sets this. */
  LOCAL_DEV_ORIGINS?: string;
  BODY_ENCRYPTION_ROOT_KEY?: string;
  BODY_ENCRYPTION_KEY_ID?: string;
  BODY_ACCESS_JWT_SECRET: string;
  CONVEX_SITE_URL: string;
  CF_VERSION_METADATA?: { id: string };
}

interface Variables {
  logger: Logger;
}

const PRODUCTION_ORIGINS = ['https://trace-flow.dev'];
const NON_PROD_ORIGINS = [
  'https://preview.trace-flow.dev',
  'https://trace-flow-web-dev.isaac-a46.workers.dev',
  'https://trace-flow-web-preview.isaac-a46.workers.dev',
];

const DEV_ORIGINS = ['http://localhost:3000', 'http://localhost:8788'];
const ALLOWED_BROWSER_HEADERS = [
  'Content-Type',
  'Authorization',
  'Baggage',
  'Sentry-Trace',
  'Traceparent',
  'Tracestate',
];

export const apiApp = new Hono<{ Bindings: Env; Variables: Variables }>();

apiApp.use('*', (c, next) =>
  withNativeTrace((c.executionCtx as ExecutionContext).tracing, 'trace_flow.raw_request', next),
);

apiApp.use('*', async (c: Context<{ Bindings: Env; Variables: Variables }, string>, next) => {
  const isDev = c.env.SENTRY_ENVIRONMENT !== 'prod';
  const allowed = isDev
    ? [
        ...PRODUCTION_ORIGINS,
        ...NON_PROD_ORIGINS,
        ...DEV_ORIGINS,
        ...(c.env.LOCAL_DEV_ORIGINS?.split(',') ?? []),
      ]
    : PRODUCTION_ORIGINS;
  const mw = cors({
    origin: (origin) => (allowed.includes(origin) ? origin : null),
    allowMethods: ['GET', 'OPTIONS'],
    allowHeaders: ALLOWED_BROWSER_HEADERS,
  });
  return mw(c, next);
});

apiApp.use('*', async (c, next) => {
  await next();
  applySecurityHeaders(c.res.headers);
});

apiApp.use('*', async (c, next) => {
  const logger = createWorkerLogger({
    service: 'raw-api',
    request: c.req.raw,
    axiom: axiomConfigFromEnv(c.env),
    context: {
      component: 'http',
    },
  });
  c.set('logger', logger);
  const start = Date.now();
  await next();
  if (c.req.method !== 'OPTIONS') {
    logger.info('raw_api.request_complete', {
      status: c.res.status,
      latencyMs: Date.now() - start,
    });
  }
  c.executionCtx.waitUntil(logger.flush());
});

apiApp.get('/healthz', (c) => c.json({ status: 'ok' }));

apiApp.get('/bodies/:requestId', async (c) => {
  const logger = c.get('logger');
  const requestId = c.req.param('requestId');
  const requestLogger = logger.child({
    requestId,
    operation: 'fetch_bodies',
  });

  const token = readBearerToken(c.req.header('Authorization'));
  if (!token) {
    return c.json({ error: 'Missing authorization' }, 401);
  }

  if (!c.env.BODY_ACCESS_JWT_SECRET) {
    requestLogger.error('api.body_access_secret_missing');
    return c.json({ error: 'Server configuration error' }, 500);
  }

  const bodyAccess = await verifyBodyAccessToken(token, c.env.BODY_ACCESS_JWT_SECRET);
  if (!bodyAccess) {
    requestLogger.warn('api.body_access_token_invalid');
    return c.json({ error: 'Invalid token' }, 401);
  }

  if (bodyAccess.requestId !== requestId) {
    requestLogger.warn('api.body_access_request_mismatch', {
      tokenRequestId: bodyAccess.requestId,
    });
    return c.json({ error: 'Forbidden', message: 'Request mismatch' }, 403);
  }

  const authorization = await authorizeBodyAccess(c.env, bodyAccess);
  if (typeof authorization === 'object' && 'unavailable' in authorization) {
    requestLogger.error('api.body_access_authorization_unavailable', undefined, {
      reason: authorization.unavailable,
      status: authorization.status,
    });
    return c.json({ error: 'Authorization unavailable' }, 503, { 'Retry-After': '1' });
  }
  if (authorization === 'denied') {
    requestLogger.warn('api.body_access_revoked');
    return c.json({ error: 'Forbidden' }, 403);
  }

  const limit = await c.env.BODIES_LIMITER.limit({ key: bodyAccess.sub });
  if (!limit.success) {
    requestLogger.warn('api.rate_limited', { route: 'bodies', keyClass: 'user' });
    return c.json({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
  }
  const storedBodies = await getStoredBodies(
    c.env.STORAGE,
    requestId,
    requestLogger,
    {
      rootKeyBase64: c.env.BODY_ENCRYPTION_ROOT_KEY,
      keyId: c.env.BODY_ENCRYPTION_KEY_ID,
    },
    bodyAccess.orgId,
  );
  if (!storedBodies) {
    requestLogger.warn('api.bodies_not_found');
    return c.json({ error: 'Bodies not found' }, 404);
  }

  // Verify the requesting user belongs to the org that owns this object
  const orgId = storedBodies.orgId;
  if (!orgId) {
    requestLogger.warn('api.bodies_forbidden_missing_org');
    return c.json({ error: 'Forbidden', message: 'Object missing organization metadata' }, 403);
  }

  if (bodyAccess.orgId !== orgId) {
    requestLogger.warn('api.bodies_forbidden_wrong_org', {
      orgId,
      subject: bodyAccess.sub,
      tokenOrgId: bodyAccess.orgId,
    });
    return c.json({ error: 'Forbidden', message: 'Organization mismatch' }, 403);
  }

  if (!isBodyVisible(storedBodies.uploaded, authorization.retentionDays)) {
    requestLogger.warn('api.bodies_expired', {
      orgId,
      retentionDays: authorization.retentionDays,
    });
    return c.json({ error: 'Bodies expired under current retention policy' }, 410);
  }

  return c.json(storedBodies.payload, 200, {
    'Cache-Control': 'private, no-store',
    Vary: 'Authorization',
  });
});

apiApp.notFound((c) => c.json({ error: 'Not found' }, 404));

const instrumentedApi = Sentry.withSentry(
  (env: Env) => ({
    dsn: env.SENTRY_DSN,
    release: env.CF_VERSION_METADATA?.id,
    environment: env.SENTRY_ENVIRONMENT ?? 'development',
    tracesSampleRate: sentryTracesSampleRate(env.SENTRY_ENVIRONMENT ?? 'development'),
    tracePropagationTargets: TRACE_FLOW_PROPAGATION_TARGETS,
    ...sentryRequestPrivacy(),
  }),
  apiApp,
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return instrumentedApi.fetch(normalizeTraceRequest(request), env, ctx);
  },
};
