import { v } from 'convex/values';
import { internal } from './_generated/api';
import { internalAction } from './_generated/server';
import { generateRecapToken, tinybirdApiUrl, type RecapPipe } from './integrations/tinybird';
import { buildRecapStats, type RecapRows } from './recapStats';
import { fetchPipe, withTinybirdTracing } from './tinybirdTracing';

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 30_000;
const QUERY_TIMEOUT_MS = 60_000;

/** Reads one person's year from Tinybird and stores the result. Scheduled by `recap.ensure`. */
export const build = internalAction({
  args: { recapId: v.id('yearRecaps'), requestedAt: v.number(), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { attempt, ...run }) => {
    const input = await ctx.runQuery(internal.recap.buildInput, run);
    if (!input) return null;

    const coveredThrough = Math.min(Date.now(), Date.UTC(input.year + 1, 0, 1));
    try {
      const token = await generateRecapToken(input);
      const params = {
        time_zone: input.timeZone,
        year_start: `${input.year}-01-01 00:00:00`,
        year_end: `${input.year + 1}-01-01 00:00:00`,
      };
      const rows = await withTinybirdTracing(async (sentryScope) => {
        const read = <P extends RecapPipe>(pipe: P) =>
          fetchPipe<RecapRows[P][number]>({
            baseUrl: tinybirdApiUrl,
            token,
            pipe,
            params,
            requireData: true,
            signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
            sentryScope,
          });
        const [activity, models, providers, sessions, time, projects, tools, files, api] =
          await Promise.all([
            read('agent_recap_activity'),
            read('agent_recap_models'),
            read('agent_recap_providers'),
            read('agent_recap_sessions'),
            read('agent_recap_time'),
            read('agent_recap_projects'),
            read('agent_recap_tools'),
            read('agent_recap_files'),
            read('llm_recap_usage'),
          ]);
        return {
          agent_recap_activity: activity,
          agent_recap_models: models,
          agent_recap_providers: providers,
          agent_recap_sessions: sessions,
          agent_recap_time: time,
          agent_recap_projects: projects,
          agent_recap_tools: tools,
          agent_recap_files: files,
          llm_recap_usage: api,
        };
      });
      const stats = buildRecapStats(rows);
      await ctx.runMutation(internal.recap.finish, {
        ...run,
        outcome: stats ? { status: 'ready', stats, coveredThrough } : { status: 'empty' },
      });
    } catch (error) {
      if (attempt < MAX_ATTEMPTS) {
        await ctx.scheduler.runAfter(attempt * RETRY_DELAY_MS, internal.recapBuild.build, {
          ...run,
          attempt: attempt + 1,
        });
      } else {
        await ctx.runMutation(internal.recap.finish, { ...run, outcome: { status: 'failed' } });
      }
      throw error;
    }
    return null;
  },
});
