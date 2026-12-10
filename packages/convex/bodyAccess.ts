import { SignJWT } from 'jose';
import { action, internalQuery, type ActionCtx } from './_generated/server';
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { TinybirdQueryError } from '@trace-flow/tinybird-client';
import { runAdminSql } from './tinybirdTracing';
import {
  BODY_ACCESS_TOKEN_AUDIENCE,
  BODY_ACCESS_TOKEN_ISSUER,
  BODY_ACCESS_TOKEN_SCOPE,
  RETENTION_DAYS,
  BODY_ACCESS_TOKEN_TTL_SECONDS,
} from '@trace-flow/types';
import { extractSub, getActiveOrganizationMembership, requireEnabledUser } from './auth/users';
import { rateLimiter } from './rateLimits';
import { resolveApiKeyAnalyticsId } from './lib/apiKeyHelpers';
import { NORMALIZED_API_KEY_SQL, sanitizeAnalyticsKeyIds, sqlStringLiteral } from './tinybirdSql';

import { getSubscriptionByOrgId } from './billing/currentPeriod';

const BODY_ACCESS_DENIED_MESSAGE = 'Body access denied';

function getBodyAccessSecret(): Uint8Array {
  const secret = process.env.BODY_ACCESS_JWT_SECRET;
  if (!secret) throw new Error('BODY_ACCESS_JWT_SECRET environment variable is not set');
  return new TextEncoder().encode(secret);
}

function getTinybirdAdminToken(): string {
  const token = process.env.TINYBIRD_ADMIN_TOKEN;
  if (!token) throw new Error('TINYBIRD_ADMIN_TOKEN environment variable is not set');
  return token;
}

function getTinybirdApiUrl(): string {
  return process.env.TINYBIRD_API_URL ?? 'https://api.us-west-2.aws.tinybird.co';
}

function assertValidRequestId(requestId: string) {
  if (requestId.length === 0 || requestId.length > 256 || requestId.includes('/')) {
    throw new Error('Invalid request id');
  }
}

export function bodyAccessRateLimitKey(userId: string): string {
  return userId;
}

export function buildBodyAccessOwnershipSql(params: {
  requestId: string;
  analyticsKeyIds: string[];
}): string | null {
  const analyticsKeyIdLiterals = sanitizeAnalyticsKeyIds(params.analyticsKeyIds).map(
    sqlStringLiteral,
  );
  if (analyticsKeyIdLiterals.length === 0) return null;

  return [
    'SELECT 1',
    'FROM otel_trace_spans',
    `WHERE ${NORMALIZED_API_KEY_SQL} IN (${analyticsKeyIdLiterals.join(',')})`,
    `  AND JSONExtractString(SpanAttributes, 'gen_ai.request_id') = ${sqlStringLiteral(params.requestId)}`,
    'LIMIT 1',
    'FORMAT JSON',
  ].join('\n');
}

async function assertRequestVisibleToSubject(
  ctx: ActionCtx,
  subject: { userId: Id<'users'> },
  requestId: string,
) {
  const apiKeys = await ctx.runQuery(internal.apiKeys.listForUser, {
    userId: subject.userId,
  });
  const resolvedIds = (
    await Promise.all(apiKeys.map((apiKey) => resolveApiKeyAnalyticsId(apiKey)))
  ).filter((id): id is string => id !== null);
  const sql = buildBodyAccessOwnershipSql({
    requestId,
    analyticsKeyIds: resolvedIds,
  });

  if (!sql) {
    throw new Error(BODY_ACCESS_DENIED_MESSAGE);
  }

  let rows: Record<string, unknown>[];
  try {
    rows = await runAdminSql({
      baseUrl: getTinybirdApiUrl(),
      adminToken: getTinybirdAdminToken(),
      sql,
    });
  } catch (error) {
    if (error instanceof TinybirdQueryError) {
      throw new Error('Body access validation unavailable');
    }
    throw error;
  }

  if (rows.length === 0) {
    throw new Error(BODY_ACCESS_DENIED_MESSAGE);
  }
}

export const currentSubject = internalQuery({
  args: {},
  returns: v.object({
    sub: v.string(),
    userId: v.id('users'),
    orgId: v.id('organizations'),
  }),
  handler: async (ctx) => {
    const user = await requireEnabledUser(ctx);
    if (!user.orgId) throw new Error('Active organization membership required');

    const [membership, org] = await Promise.all([
      ctx.db
        .query('organizationMembers')
        .withIndex('by_user_org', (q) => q.eq('userId', user._id).eq('orgId', user.orgId!))
        .filter((q) => q.eq(q.field('status'), 'active'))
        .first(),
      ctx.db.get(user.orgId),
    ]);

    if (!membership || !org || org.deletedAt) {
      throw new Error('Active organization membership required');
    }

    const sub = user.tokenIdentifier ? extractSub(user.tokenIdentifier) : null;
    if (!sub) throw new Error('Authenticated subject is unavailable');

    return { sub, userId: user._id, orgId: user.orgId };
  },
});

export const authorizeSubject = internalQuery({
  args: {
    sub: v.string(),
    userId: v.id('users'),
    orgId: v.id('organizations'),
  },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    if (
      !user ||
      !user.enabled ||
      user.orgId !== args.orgId ||
      extractSub(user.tokenIdentifier) !== args.sub
    ) {
      return null;
    }
    const membership = await getActiveOrganizationMembership(ctx, user);
    if (membership?.orgId !== args.orgId) return null;
    const subscription = await getSubscriptionByOrgId(ctx, args.orgId);
    return RETENTION_DAYS[subscription?.tier ?? 'hobby'];
  },
});

export const issueToken = action({
  args: { requestId: v.string() },
  returns: v.object({
    token: v.string(),
    expiresAt: v.number(),
  }),
  handler: async (ctx, args) => {
    assertValidRequestId(args.requestId);
    const subject = await ctx.runQuery(internal.bodyAccess.currentSubject, {});

    await rateLimiter.limit(ctx, 'bodyAccessToken', {
      key: bodyAccessRateLimitKey(subject.userId),
      throws: true,
    });

    await assertRequestVisibleToSubject(ctx, subject, args.requestId);

    const expiresAt = Math.floor(Date.now() / 1000) + BODY_ACCESS_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({
      sub: subject.sub,
      userId: subject.userId,
      orgId: subject.orgId,
      requestId: args.requestId,
      scope: BODY_ACCESS_TOKEN_SCOPE,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(BODY_ACCESS_TOKEN_ISSUER)
      .setAudience(BODY_ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(getBodyAccessSecret());

    return { token, expiresAt };
  },
});
