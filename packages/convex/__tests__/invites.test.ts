import { describe, it, expect, vi } from 'vitest';
import { acceptInvite } from '../auth/invites';

// ---------------------------------------------------------------------------
// invites.ts handler logic tests
// ---------------------------------------------------------------------------

const INVITE_EXPIRY_DAYS = 7;

function makeInvite(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'invite_id' as any,
    email: 'invitee@example.com',
    invitedBy: 'admin_user_id' as any,
    orgId: 'org_id' as any,
    status: 'pending' as const,
    token: 'token-uuid',
    expiresAt: Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

function makeIdentity(overrides: Record<string, unknown> = {}) {
  return {
    tokenIdentifier: 'token|123',
    email: 'invitee@example.com',
    emailVerified: true,
    ...overrides,
  };
}

function makeCtx({
  identity = makeIdentity(),
  invite = null,
  user = null,
}: {
  identity?: Record<string, unknown> | null;
  invite?: ReturnType<typeof makeInvite> | null;
  user?: Record<string, unknown> | null;
} = {}) {
  const dbPatch = vi.fn().mockResolvedValue(undefined);

  return {
    auth: {
      getUserIdentity: vi.fn().mockResolvedValue(identity),
    },
    db: {
      patch: dbPatch,
      query: vi.fn().mockImplementation((table: string) => ({
        withIndex: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(table === 'users' ? user : invite),
      })),
    },
    _dbPatch: dbPatch,
  };
}

describe('acceptInvite handler logic', () => {
  type AcceptInviteHandler = (
    ctx: ReturnType<typeof makeCtx>,
    args: { token: string },
  ) => Promise<{ email: string }>;

  const callAcceptInvite = (ctx: ReturnType<typeof makeCtx>, token = 'token-uuid') =>
    (acceptInvite as unknown as { _handler: AcceptInviteHandler })._handler(ctx, { token });

  it('throws when authenticated email does not match invite email', async () => {
    const invite = makeInvite({ email: 'invitee@example.com' });
    const ctx = makeCtx({
      invite,
      identity: makeIdentity({ email: 'other@example.com' }),
    });

    await expect(callAcceptInvite(ctx)).rejects.toThrow('Invite is for a different email address');
    expect(ctx._dbPatch).not.toHaveBeenCalled();
  });

  it('rejects an unverified matching email', async () => {
    const invite = makeInvite();
    const ctx = makeCtx({
      invite,
      identity: makeIdentity({ emailVerified: false }),
    });

    await expect(callAcceptInvite(ctx)).rejects.toThrow(
      'A verified email address is required to accept an invite',
    );
    expect(ctx._dbPatch).not.toHaveBeenCalled();
  });

  it('rejects a disabled account before accepting the invite', async () => {
    const ctx = makeCtx({
      invite: makeInvite(),
      user: { _id: 'user_id', enabled: false },
    });

    await expect(callAcceptInvite(ctx)).rejects.toThrow('User account is not enabled');
    expect(ctx._dbPatch).not.toHaveBeenCalled();
  });

  it('patches invite to accepted status', async () => {
    const invite = makeInvite({ email: ' Invitee@Example.COM ' });
    const ctx = makeCtx({
      invite,
      identity: makeIdentity({ email: 'invitee@example.com' }),
    });

    await expect(callAcceptInvite(ctx)).resolves.toEqual({ email: 'invitee@example.com' });

    expect(ctx._dbPatch).toHaveBeenCalledWith('invite_id', {
      email: 'invitee@example.com',
      status: 'accepted',
      acceptedAt: expect.any(Number),
    });
  });
});
