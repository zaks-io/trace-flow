import { v, type Infer } from 'convex/values';

const tokenCounts = v.object({
  input: v.number(),
  /** Includes reasoning, as every agent reports it. */
  output: v.number(),
  cacheRead: v.number(),
  cacheWrite: v.number(),
});

/** Where the work happened. The web app turns this into a name. */
const projectRef = v.object({
  fingerprint: v.string(),
  remote: v.string(),
  path: v.string(),
});

export const recapToolActivity = v.union(
  v.literal('command'),
  v.literal('read'),
  v.literal('search'),
  v.literal('edit'),
  v.literal('delegate'),
  v.literal('web'),
  v.literal('connected'),
  v.literal('other'),
);
export type RecapToolActivity = Infer<typeof recapToolActivity>;

/** One person's year, as aggregates. Costs are estimates at API list prices except `api`. */
export const recapStatsValidator = v.object({
  turns: v.number(),
  pricedTurns: v.number(),
  prompts: v.number(),
  tokens: tokenCounts,
  estimatedCostUsd: v.number(),
  /** Days with at least one turn, oldest first, in the person's time zone. */
  days: v.array(
    v.object({
      day: v.string(),
      turns: v.number(),
      tokens: v.number(),
      costUsd: v.number(),
      /** Whose models took the most turns, when any model was named. */
      provider: v.union(v.string(), v.null()),
    }),
  ),
  /** Turns by local hour, midnight first. */
  hours: v.array(v.number()),
  /** Turns by local hour of the week, 168 of them from midnight on Monday. */
  week: v.array(v.number()),
  /** Different hours of the year with at least one turn. */
  activeHours: v.number(),
  /** Time between turns up to five minutes apart, added up over every agent and subagent. */
  workedMs: v.number(),
  mostAtOnce: v.union(v.object({ agents: v.number(), at: v.number() }), v.null()),
  /** Twelve entries, January first. */
  months: v.array(
    v.object({
      turns: v.number(),
      tokens: v.number(),
      costUsd: v.number(),
      topModel: v.union(v.object({ model: v.string(), turns: v.number() }), v.null()),
    }),
  ),
  /** Who led: the provider whose models took the most turns in a day or week. */
  providers: v.object({
    /** Days led by a different provider than the last day that had a leader. */
    dailyChanges: v.number(),
    weeklyChanges: v.number(),
    /** The most days in a row, among days with a leader, that one provider led. */
    longestLead: v.union(
      v.object({ provider: v.string(), from: v.string(), to: v.string(), days: v.number() }),
      v.null(),
    ),
    ranked: v.array(v.object({ provider: v.string(), turns: v.number(), daysLed: v.number() })),
  }),
  modelCount: v.number(),
  models: v.array(
    v.object({ model: v.string(), turns: v.number(), tokens: v.number(), costUsd: v.number() }),
  ),
  agents: v.array(
    v.object({
      source: v.string(),
      turns: v.number(),
      costUsd: v.number(),
      topModel: v.union(v.string(), v.null()),
    }),
  ),
  conversations: v.number(),
  longest: v.union(
    v.object({
      turns: v.number(),
      startedAt: v.number(),
      endedAt: v.number(),
      tokens: v.number(),
      costUsd: v.number(),
      source: v.string(),
      project: projectRef,
    }),
    v.null(),
  ),
  subagents: v.object({
    count: v.number(),
    mostInOneConversation: v.number(),
    turns: v.number(),
    models: v.array(v.object({ model: v.string(), turns: v.number() })),
  }),
  tools: v.object({
    calls: v.number(),
    failures: v.number(),
    activities: v.array(v.object({ activity: recapToolActivity, calls: v.number() })),
    topCommand: v.union(v.object({ name: v.string(), calls: v.number() }), v.null()),
  }),
  files: v.object({
    edits: v.number(),
    count: v.number(),
    extensions: v.array(v.object({ extension: v.string(), edits: v.number() })),
    mostEdited: v.union(
      v.object({ path: v.string(), fingerprint: v.string(), edits: v.number() }),
      v.null(),
    ),
  }),
  projectCount: v.number(),
  projects: v.array(
    v.object({
      ...projectRef.fields,
      turns: v.number(),
      activeDays: v.number(),
      costUsd: v.number(),
    }),
  ),
  pullRequests: v.number(),
  /** Metered use through the person's own Trace Flow API keys, until they delete one of them. */
  api: v.union(
    v.object({
      requests: v.number(),
      tokens: v.number(),
      costUsd: v.number(),
      topModel: v.string(),
    }),
    v.null(),
  ),
});

export const recapStatus = v.union(
  v.literal('building'),
  v.literal('ready'),
  v.literal('empty'),
  v.literal('failed'),
);

export const yearRecapFields = {
  orgId: v.id('organizations'),
  userId: v.id('users'),
  year: v.number(),
  timeZone: v.string(),
  status: recapStatus,
  /** Also identifies the current build, so a superseded one cannot save. */
  requestedAt: v.number(),
  stats: v.optional(recapStatsValidator),
  coveredThrough: v.optional(v.number()),
  seenAt: v.optional(v.number()),
};

export type RecapProviders = Infer<typeof recapStatsValidator>['providers'];
