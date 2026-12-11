import { mutation, query } from './_generated/server';
import { ConvexError, v } from 'convex/values';
import { requireAuthenticated } from './auth/auth';

const RETIRED_ALERTS_MESSAGE =
  'Legacy trace alerts have been retired. Reload the page to manage cost alerts.';

const alertFieldValidator = v.union(
  v.literal('duration_ms'),
  v.literal('tokens_per_second'),
  v.literal('total_tokens'),
  v.literal('prompt_tokens'),
  v.literal('completion_tokens'),
  v.literal('ttft_ms'),
  v.literal('is_error'),
  v.literal('http_status_code'),
  v.literal('cost_total'),
);

const alertOperatorValidator = v.union(
  v.literal('gt'),
  v.literal('gte'),
  v.literal('lt'),
  v.literal('lte'),
  v.literal('eq'),
  v.literal('neq'),
);

const alertSeverityValidator = v.union(v.literal('info'), v.literal('warning'), v.literal('error'));

/**
 * Retired compatibility shims kept across the Convex-before-Web rollout window so the
 * previous Web Worker bundle does not fail rendering `/app/alerts`, `/app/requests`,
 * `/app/traces`, or `/app/trace/[traceId]` before the new Web bundle finishes deploying.
 * All mutations reject writes immediately; remove this module after the rollout completes.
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

export const create = mutation({
  args: {
    name: v.string(),
    field: alertFieldValidator,
    operator: alertOperatorValidator,
    value: v.union(v.number(), v.string(), v.boolean()),
    severity: alertSeverityValidator,
  },
  returns: v.null(),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    throw new ConvexError(RETIRED_ALERTS_MESSAGE);
  },
});

export const update = mutation({
  args: {
    id: v.id('alerts'),
    name: v.optional(v.string()),
    field: v.optional(alertFieldValidator),
    operator: v.optional(alertOperatorValidator),
    value: v.optional(v.union(v.number(), v.string(), v.boolean())),
    severity: v.optional(alertSeverityValidator),
  },
  returns: v.null(),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    throw new ConvexError(RETIRED_ALERTS_MESSAGE);
  },
});

export const toggle = mutation({
  args: { id: v.id('alerts') },
  returns: v.null(),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    throw new ConvexError(RETIRED_ALERTS_MESSAGE);
  },
});

export const remove = mutation({
  args: { id: v.id('alerts') },
  returns: v.null(),
  handler: async (ctx) => {
    await requireAuthenticated(ctx);
    throw new ConvexError(RETIRED_ALERTS_MESSAGE);
  },
});
