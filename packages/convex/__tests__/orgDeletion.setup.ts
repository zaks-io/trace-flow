import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import type { ConvexTest } from './convexTest.setup';

export async function beginDeletionSweep(t: ConvexTest, orgId: Id<'organizations'>) {
  const run = { orgId, runId: crypto.randomUUID() };
  await t.mutation(internal.admin.orgDeletion.claimOrgDeletion, run);
  await t.mutation(internal.admin.orgDeletion.confirmExternalErasure, {
    ...run,
    step: 'agentIngestion',
  });
  await t.mutation(internal.admin.orgDeletion.confirmExternalErasure, {
    ...run,
    step: 'tinybird',
  });
  return run;
}
