import { v } from 'convex/values';
import { QUOTA_PROVIDERS } from '@trace-flow/types';

const provider = v.union(...QUOTA_PROVIDERS.map((name) => v.literal(name)));

const windowValidator = v.object({
  key: v.string(),
  label: v.union(v.string(), v.null()),
  lengthMinutes: v.union(v.number(), v.null()),
  usedPercent: v.number(),
  resetsAt: v.union(v.number(), v.null()),
});

/** One provider account's limits, as a Collector reports them. */
export const providerQuotaReadingFields = {
  provider,
  accountKey: v.string(),
  accountHint: v.union(v.string(), v.null()),
  plan: v.union(v.string(), v.null()),
  windows: v.array(windowValidator),
};

/** One limit at the moment it changed. */
export const providerQuotaSampleFields = {
  provider,
  accountKey: v.string(),
  windowKey: v.string(),
  usedPercent: v.number(),
  resetsAt: v.union(v.number(), v.null()),
};
