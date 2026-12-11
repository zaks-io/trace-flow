import { query } from './_generated/server';
import { v } from 'convex/values';
import { requireAuthenticated } from './auth/auth';

/**
 * Table-free compatibility shims kept while older open dashboard tabs may still
 * hold active Convex subscriptions to `alerts:list` or `alerts:listEnabled`
 * from before TRA-518 removed legacy trace alerts.
 */
export const list = query({
  args: {},
  returns: v.array(v.any()),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    return [];
  },
});

export const listEnabled = query({
  args: {},
  returns: v.array(v.any()),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    return [];
  },
});
