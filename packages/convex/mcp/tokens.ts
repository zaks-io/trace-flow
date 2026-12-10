import { SignJWT, jwtVerify, importSPKI } from 'jose';
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from '../_generated/server';
import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { sha256Hex } from '@trace-flow/utils';
import {
  MCP_ACCESS_TOKEN_ALG,
  MCP_ACCESS_TOKEN_KID,
  MCP_ACCESS_TOKEN_TTL_SECONDS,
  type AccessTokenPayload,
} from '@trace-flow/mcp-core';
import { getSigningKey } from './keys';
import { s256Challenge } from '../httpRoutes/mcpPkce';
import {
  encryptField,
  ensureEncryptedField,
  FIELD_ENCRYPTION_PURPOSES,
  FIELD_ENCRYPTION_VERSION,
} from '../lib/fieldEncryption';

const ACCESS_TOKEN_TTL_SECONDS = MCP_ACCESS_TOKEN_TTL_SECONDS;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Clients such as Claude Code share one stored credential across concurrent processes, and
// they all refresh the same expiring access token at once. Strict single-use rotation makes
// every loser present a just-rotated token, get invalid_grant, and wipe the shared credential.
const REFRESH_TOKEN_REUSE_GRACE_MS = 2 * 60 * 1000;
// Bounds how many parallel chains one leaked token can fork while it is in grace.
const REFRESH_TOKEN_MAX_SUCCESSORS = 20;

const oauthGrantResultValidator = v.union(
  v.object({ error: v.string(), error_description: v.string() }),
  v.object({ userId: v.id('users'), tokenId: v.string(), resource: v.string() }),
);

const refreshGrantResultValidator = v.union(
  v.object({ error: v.string(), error_description: v.string() }),
  v.object({
    userId: v.id('users'),
    tokenId: v.string(),
    resource: v.string(),
    reusedRotatedAt: v.optional(v.number()),
  }),
);

export type { AccessTokenPayload };

let verificationKeyCache: { pem: string; key: Promise<CryptoKey> } | null = null;

function getVerificationKey(publicKeyPem: string): Promise<CryptoKey> {
  if (verificationKeyCache?.pem !== publicKeyPem) {
    verificationKeyCache = {
      pem: publicKeyPem,
      key: importSPKI(publicKeyPem, MCP_ACCESS_TOKEN_ALG),
    };
  }
  return verificationKeyCache.key;
}

interface RefreshTokenReadCtx {
  db: QueryCtx['db'];
}

interface RefreshTokenWriteCtx {
  db: MutationCtx['db'];
  scheduler: MutationCtx['scheduler'];
}

interface RefreshTokenInsert {
  hashedTokenId: string;
  userId: Id<'users'>;
  clientId: string;
  resource: string;
  auth0RefreshToken: string;
  encryptionVersion: number;
  expiresAt: number;
}

function refreshTokenExpiresAt(): number {
  return Date.now() + REFRESH_TOKEN_TTL_MS;
}

async function getRefreshTokenByHash(
  ctx: RefreshTokenReadCtx,
  hashedTokenId: string,
): Promise<Doc<'mcpRefreshTokens'> | null> {
  return ctx.db
    .query('mcpRefreshTokens')
    .withIndex('by_token_id', (q) => q.eq('hashedTokenId', hashedTokenId))
    .first();
}

async function getRefreshTokenByTokenId(
  ctx: RefreshTokenReadCtx,
  tokenId: string,
): Promise<{ hashedTokenId: string; token: Doc<'mcpRefreshTokens'> | null }> {
  const hashedTokenId = await sha256Hex(tokenId);
  return { hashedTokenId, token: await getRefreshTokenByHash(ctx, hashedTokenId) };
}

async function scheduleRefreshTokenCleanup(
  ctx: RefreshTokenWriteCtx,
  hashedTokenId: string,
  expiresAt: number,
): Promise<void> {
  await ctx.scheduler.runAt(expiresAt, internal.mcp.tokens.cleanupRefreshToken, {
    hashedTokenId,
  });
}

async function insertRefreshTokenRecord(
  ctx: RefreshTokenWriteCtx,
  token: RefreshTokenInsert,
): Promise<void> {
  await ctx.db.insert('mcpRefreshTokens', token);
  await scheduleRefreshTokenCleanup(ctx, token.hashedTokenId, token.expiresAt);
}

export async function createAccessToken(
  userId: string,
  tokenId: string,
  issuer: string,
  resource: string,
): Promise<string> {
  const signingKey = await getSigningKey();

  return new SignJWT({ userId, tokenId })
    .setProtectedHeader({ alg: MCP_ACCESS_TOKEN_ALG, kid: MCP_ACCESS_TOKEN_KID })
    .setIssuer(issuer)
    .setAudience(resource)
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .setIssuedAt()
    .sign(signingKey);
}

export async function validateAccessToken(
  token: string,
  issuer: string,
  resource: string,
): Promise<AccessTokenPayload | null> {
  const publicKeyPem = process.env.MCP_JWT_PUBLIC_KEY;
  if (!publicKeyPem) {
    throw new Error('MCP_JWT_PUBLIC_KEY not configured');
  }

  try {
    const publicKey = await getVerificationKey(publicKeyPem);
    const { payload } = await jwtVerify(token, publicKey, {
      algorithms: [MCP_ACCESS_TOKEN_ALG],
      issuer,
      audience: resource,
    });
    if (typeof payload.userId !== 'string' || typeof payload.tokenId !== 'string') {
      return null;
    }
    return { userId: payload.userId, tokenId: payload.tokenId };
  } catch {
    return null;
  }
}

export const getRefreshToken = internalQuery({
  args: { tokenId: v.string() },
  returns: v.union(
    v.object({
      _id: v.id('mcpRefreshTokens'),
      _creationTime: v.number(),
      hashedTokenId: v.string(),
      userId: v.id('users'),
      clientId: v.optional(v.string()),
      resource: v.optional(v.string()),
      expiresAt: v.number(),
      rotatedAt: v.optional(v.number()),
      successorCount: v.optional(v.number()),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const { token } = await getRefreshTokenByTokenId(ctx, args.tokenId);

    if (!token) {
      return null;
    }

    if (token.expiresAt < Date.now()) {
      return null;
    }

    const {
      auth0RefreshToken: _auth0RefreshToken,
      tokenId: _legacyTokenId,
      encryptionVersion: _encryptionVersion,
      ...safeToken
    } = token;
    return safeToken;
  },
});

export const rotateRefreshToken = internalMutation({
  args: {
    tokenId: v.string(),
    clientId: v.string(),
    resource: v.string(),
  },
  returns: refreshGrantResultValidator,
  handler: async (ctx, args) => {
    const { token } = await getRefreshTokenByTokenId(ctx, args.tokenId);
    const now = Date.now();

    if (
      !token ||
      token.expiresAt < now ||
      token.clientId !== args.clientId ||
      token.resource !== args.resource
    ) {
      return { error: 'invalid_grant', error_description: 'Invalid or expired refresh token' };
    }

    if (token.rotatedAt === undefined) {
      const graceExpiresAt = Math.min(token.expiresAt, now + REFRESH_TOKEN_REUSE_GRACE_MS);
      await ctx.db.patch(token._id, {
        rotatedAt: now,
        expiresAt: graceExpiresAt,
        successorCount: 1,
      });
      await scheduleRefreshTokenCleanup(ctx, token.hashedTokenId, graceExpiresAt);
    } else {
      const successorCount = token.successorCount ?? 1;
      if (successorCount >= REFRESH_TOKEN_MAX_SUCCESSORS) {
        return { error: 'invalid_grant', error_description: 'Invalid or expired refresh token' };
      }
      await ctx.db.patch(token._id, { successorCount: successorCount + 1 });
    }

    const tokenId = crypto.randomUUID();
    const hashedTokenId = await sha256Hex(tokenId);
    const { value: encryptedRefreshToken } = await ensureEncryptedField(
      token.auth0RefreshToken,
      {
        purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
        binding: String(token.userId),
      },
      token.encryptionVersion,
    );

    await insertRefreshTokenRecord(ctx, {
      hashedTokenId,
      userId: token.userId,
      clientId: args.clientId,
      resource: args.resource,
      auth0RefreshToken: encryptedRefreshToken,
      encryptionVersion: FIELD_ENCRYPTION_VERSION,
      expiresAt: refreshTokenExpiresAt(),
    });

    return {
      userId: token.userId,
      tokenId,
      resource: args.resource,
      ...(token.rotatedAt === undefined ? {} : { reusedRotatedAt: token.rotatedAt }),
    };
  },
});

const AUTH_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export const createAuthCode = internalMutation({
  args: {
    userId: v.id('users'),
    clientId: v.string(),
    redirectUri: v.string(),
    resource: v.string(),
    codeChallenge: v.string(),
    codeChallengeMethod: v.literal('S256'),
    auth0RefreshToken: v.string(),
  },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const code = crypto.randomUUID();
    const codeHash = await sha256Hex(code);
    const expiresAt = Date.now() + AUTH_CODE_TTL_MS;
    const encryptedRefreshToken = await encryptField(args.auth0RefreshToken, {
      purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
      binding: String(args.userId),
    });

    await ctx.db.insert('mcpAuthCodes', {
      codeHash,
      userId: args.userId,
      clientId: args.clientId,
      redirectUri: args.redirectUri,
      resource: args.resource,
      codeChallenge: args.codeChallenge,
      codeChallengeMethod: args.codeChallengeMethod,
      auth0RefreshToken: encryptedRefreshToken,
      encryptionVersion: FIELD_ENCRYPTION_VERSION,
      expiresAt,
      used: false,
    });

    await ctx.scheduler.runAt(expiresAt, internal.mcp.tokens.cleanupAuthCode, { codeHash });

    return code;
  },
});

export const exchangeAuthCode = internalMutation({
  args: {
    code: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    resource: v.string(),
    codeVerifier: v.string(),
  },
  returns: oauthGrantResultValidator,
  handler: async (ctx, args) => {
    const codeHash = await sha256Hex(args.code);
    const authCode =
      (await ctx.db
        .query('mcpAuthCodes')
        .withIndex('by_code_hash', (q) => q.eq('codeHash', codeHash))
        .first()) ??
      (await ctx.db
        .query('mcpAuthCodes')
        .withIndex('by_code', (q) => q.eq('code', args.code))
        .first());

    if (!authCode) {
      return { error: 'invalid_grant', error_description: 'Authorization code not found' };
    }

    if (authCode.used) {
      return { error: 'invalid_grant', error_description: 'Authorization code already used' };
    }

    if (authCode.expiresAt < Date.now()) {
      return { error: 'invalid_grant', error_description: 'Authorization code expired' };
    }

    if (authCode.redirectUri !== args.redirectUri) {
      return { error: 'invalid_grant', error_description: 'Redirect URI mismatch' };
    }

    if (!authCode.clientId || authCode.clientId !== args.clientId) {
      return { error: 'invalid_grant', error_description: 'Client ID mismatch' };
    }

    if (!authCode.resource || authCode.resource !== args.resource) {
      return { error: 'invalid_grant', error_description: 'Resource mismatch' };
    }

    if (!authCode.codeChallenge || authCode.codeChallengeMethod !== 'S256') {
      return { error: 'invalid_grant', error_description: 'PKCE challenge missing' };
    }

    if ((await s256Challenge(args.codeVerifier)) !== authCode.codeChallenge) {
      return { error: 'invalid_grant', error_description: 'Code verifier mismatch' };
    }

    // Mark code as used
    await ctx.db.patch(authCode._id, { used: true });

    // Create refresh token
    const tokenId = crypto.randomUUID();
    const hashedTokenId = await sha256Hex(tokenId);
    const { value: encryptedRefreshToken } = await ensureEncryptedField(
      authCode.auth0RefreshToken,
      {
        purpose: FIELD_ENCRYPTION_PURPOSES.mcpAuth0RefreshToken,
        binding: String(authCode.userId),
      },
      authCode.encryptionVersion,
    );

    await insertRefreshTokenRecord(ctx, {
      hashedTokenId,
      userId: authCode.userId,
      clientId: authCode.clientId,
      resource: authCode.resource,
      auth0RefreshToken: encryptedRefreshToken,
      encryptionVersion: FIELD_ENCRYPTION_VERSION,
      expiresAt: refreshTokenExpiresAt(),
    });

    return {
      userId: authCode.userId,
      tokenId,
      resource: authCode.resource,
    };
  },
});

export { ACCESS_TOKEN_TTL_SECONDS };

export const cleanupRefreshToken = internalMutation({
  args: { hashedTokenId: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<void> => {
    const token = await getRefreshTokenByHash(ctx, args.hashedTokenId);

    if (token && token.expiresAt <= Date.now()) {
      await ctx.db.delete(token._id);
    }
  },
});

export const cleanupAuthCode = internalMutation({
  args: {
    codeHash: v.optional(v.string()),
    code: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<void> => {
    const derivedCodeHash = args.codeHash ?? (args.code ? await sha256Hex(args.code) : undefined);
    let authCode: Doc<'mcpAuthCodes'> | null = null;
    if (derivedCodeHash) {
      authCode = await ctx.db
        .query('mcpAuthCodes')
        .withIndex('by_code_hash', (q) => q.eq('codeHash', derivedCodeHash))
        .first();
    }
    if (!authCode && args.code) {
      authCode = await ctx.db
        .query('mcpAuthCodes')
        .withIndex('by_code', (q) => q.eq('code', args.code))
        .first();
    }

    if (authCode) {
      await ctx.db.delete(authCode._id);
    }
  },
});
