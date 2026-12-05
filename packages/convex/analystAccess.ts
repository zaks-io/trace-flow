import { requireActiveOrganizationMembership } from './auth/userHelpers';
import { isActiveProSubscription } from './billing/subscriptions';
import { internal } from './_generated/api';
import type { ActionCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';

export const ANALYST_PRO_REQUIRED_MESSAGE = 'Analyst requires an active Pro subscription.';

export type EnabledOrgUser = Doc<'users'> & { orgId: Id<'organizations'> };

export async function getEnabledActionUser(ctx: ActionCtx): Promise<EnabledOrgUser> {
  return (await requireActiveOrganizationMembership(ctx)).user;
}

export async function getEnabledUserById(
  ctx: ActionCtx,
  userId: Id<'users'>,
): Promise<EnabledOrgUser> {
  const user = await ctx.runQuery(internal.auth.users.getUserById, { id: userId });
  if (!user) {
    throw new Error('User not found. Please log in again.');
  }
  if (!user.enabled) {
    throw new Error('User account is not enabled. Please contact support.');
  }
  if (!user.orgId) {
    throw new Error('User is not attached to an organization.');
  }
  return user as EnabledOrgUser;
}

export async function requireAnalystProEntitlement(
  ctx: ActionCtx,
  orgId: Id<'organizations'>,
): Promise<void> {
  const subscription = await ctx.runQuery(internal.billing.subscriptions.getByOrgId, { orgId });
  if (!isActiveProSubscription(subscription)) {
    throw new Error(ANALYST_PRO_REQUIRED_MESSAGE);
  }
}
