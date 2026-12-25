import type { ActionCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { isConvexDocumentId } from './shared';

/** Who the ingest Worker says a request is from, read from its KV copy of the credential. */
export interface ClaimedCollectorIdentity {
  orgId: string;
  userId: string;
  collectorId: string;
  hashedSecret: string;
}

type CollectorIdentityFailure =
  | { reason: 'org_id_invalid'; status: 400; error: 'Invalid organization id' }
  | { reason: 'org_not_found'; status: 404; error: 'Organization not found' }
  | { reason: 'user_id_invalid'; status: 400; error: 'Invalid user id' }
  | { reason: 'credential_invalid'; status: 404; error: 'Collector credential not found' }
  | { reason: 'user_invalid'; status: 404; error: 'User not found in organization' };

type CollectorIdentity =
  | {
      ok: true;
      orgId: Id<'organizations'>;
      userId: Id<'users'>;
      credential: Doc<'collectorCredentials'>;
    }
  | ({ ok: false } & CollectorIdentityFailure);

/**
 * Checks a claimed identity against Convex, which is authoritative: the KV copy can outlive a
 * revoked credential, a removed member or a deleted organization.
 */
export async function verifyCollectorIdentity(
  ctx: ActionCtx,
  claimed: ClaimedCollectorIdentity,
): Promise<CollectorIdentity> {
  if (!isConvexDocumentId(claimed.orgId)) {
    return { ok: false, reason: 'org_id_invalid', status: 400, error: 'Invalid organization id' };
  }
  const orgId = claimed.orgId as Id<'organizations'>;
  const org = await ctx.runQuery(internal.auth.organizations.getByIdInternal, { id: orgId });
  if (!org || org.deletionStartedAt !== undefined || org.deletedAt !== undefined) {
    return { ok: false, reason: 'org_not_found', status: 404, error: 'Organization not found' };
  }

  if (!isConvexDocumentId(claimed.userId)) {
    return { ok: false, reason: 'user_id_invalid', status: 400, error: 'Invalid user id' };
  }
  const userId = claimed.userId as Id<'users'>;
  if (!/^[a-f0-9]{64}$/u.test(claimed.hashedSecret)) {
    return {
      ok: false,
      reason: 'credential_invalid',
      status: 404,
      error: 'Collector credential not found',
    };
  }

  const [user, activeMembership, credential] = await Promise.all([
    ctx.runQuery(internal.auth.users.getUserById, { id: userId }),
    ctx.runQuery(internal.auth.users.hasActiveOrganizationMembership, { userId }),
    ctx.runQuery(internal.integrations.cloudflare.getCollectorCredentialSyncData, {
      hashedSecret: claimed.hashedSecret,
    }),
  ]);
  if (
    user?.orgId !== orgId ||
    !activeMembership ||
    credential?.orgId !== orgId ||
    credential.userId !== userId ||
    credential.collectorId !== claimed.collectorId
  ) {
    return {
      ok: false,
      reason: 'user_invalid',
      status: 404,
      error: 'User not found in organization',
    };
  }
  return { ok: true, orgId, userId, credential };
}
