import { agentAnalyticsDayBounds } from '@trace-flow/utils';
import { decodeJwt } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { RECAP_BUILDS_UNTIL, RECAP_YEAR } from '../recap';
import { initConvexTest, type ConvexTest } from './convexTest.setup';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const NOW = Date.UTC(2026, 11, 27, 20);
const TIME_ZONE = 'America/Los_Angeles';

const ACTIVITY = {
  day: '2026-06-01',
  hour: 10,
  turns: 4,
  prompts: 1,
  input_token_total: 1,
  output_token_total: 1,
  cache_read_token_total: 1,
  cache_write_token_total: 1,
  estimated_cost_usd: 2,
  priced_turns: 4,
};
const SESSIONS = {
  conversations: 1,
  subagent_total: 0,
  most_subagents: 0,
  longest_turns: 4,
  longest_started_ms: 1,
  longest_ended_ms: 2,
  longest_tokens: 5,
  longest_cost_usd: 2,
  longest_source: 'claude',
  longest_repo_fingerprint: 'repo',
  longest_git_remote: 'github.com/acme/widgets',
  longest_repo_path: '',
  pull_requests: 0,
};

type Pipes = Record<string, unknown[]>;
const YEAR: Pipes = {
  agent_recap_activity: [ACTIVITY],
  agent_recap_sessions: [SESSIONS],
  agent_recap_time: [{ worked_ms: 0, most_at_once: 1, most_at_once_ms: 1 }],
  agent_recap_files: [{ kind: 'total', label: '', repo_fingerprint: '', edits: 0, files: 0 }],
};

/** Answers Tinybird reads with the given rows and keeps each request. */
function stubTinybird(pipes: Pipes | 'down') {
  const requests: { url: URL; token: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const pipe = /\/v0\/pipes\/(.+)\.json$/.exec(url.pathname)?.[1];
      if (!pipe) return new Response('{}');
      const authorization = new Headers(init?.headers).get('Authorization') ?? '';
      requests.push({ url, token: authorization.replace('Bearer ', '') });
      if (pipes === 'down') return new Response('unavailable', { status: 500 });
      return Response.json({ data: pipes[pipe] ?? [] });
    }),
  );
  return requests;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv('AXIOM_TOKEN', '');
  vi.stubEnv('SENTRY_DSN', 'http://local@127.0.0.1:9/1');
  vi.stubEnv('SENTRY_ENVIRONMENT', 'test');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function seed() {
  const t = initConvexTest();
  const ids = await t.run(async (ctx) => {
    const person = (name: string) =>
      ctx.db.insert('users', {
        tokenIdentifier: name,
        email: `${name}@example.com`,
        enabled: true,
      });
    const ada = await person('ada');
    const bob = await person('bob');
    const orgId = await ctx.db.insert('organizations', { name: 'Acme', ownerId: ada });
    for (const userId of [ada, bob]) {
      await ctx.db.patch(userId, { orgId });
      await ctx.db.insert('organizationMembers', {
        orgId,
        userId,
        role: 'owner',
        status: 'active',
        joinedAt: 1,
      });
      await ctx.db.insert('apiKeys', {
        analyticsKeyId: `sha256:${(userId === ada ? 'a' : 'b').repeat(64)}`,
        keyPrefix: 'tf',
        expiresAt: 0,
        userId,
        orgId,
      });
    }
    return { ada, bob, orgId };
  });
  const as = (name: string) => t.withIdentity({ tokenIdentifier: name });
  return { t, ...ids, ada: as('ada'), bob: as('bob'), adaId: ids.ada };
}

/** Runs scheduled builds, including their retries. A failing build rejects by design. */
async function runBuilds(t: ConvexTest) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

const recaps = (t: ConvexTest) => t.run((ctx) => ctx.db.query('yearRecaps').collect());

describe('building a recap at sign-in', () => {
  it('builds once and keeps the result for that person alone', async () => {
    const requests = stubTinybird(YEAR);
    const { t, ada, bob } = await seed();

    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    expect(await ada.query(api.recap.status)).toEqual({
      year: 2026,
      status: 'building',
      seen: false,
    });
    await runBuilds(t);

    expect(await ada.query(api.recap.get)).toMatchObject({
      status: 'ready',
      timeZone: TIME_ZONE,
      coveredThrough: expect.any(Number),
      stats: { turns: 4, estimatedCostUsd: 2 },
    });
    expect(await bob.query(api.recap.get)).toBeNull();
    expect(await t.query(api.recap.get)).toBeNull();

    const reads = requests.length;
    vi.setSystemTime(NOW + 48 * HOUR_MS);
    expect(await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE })).toBe('kept');
    expect(await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE, retry: true })).toBe('kept');
    await runBuilds(t);
    expect(requests).toHaveLength(reads);
  });

  it('reads with a token fixed to the person, their organization and their own keys', async () => {
    const requests = stubTinybird(YEAR);
    const { t, ada, adaId, orgId } = await seed();
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(t);

    expect(requests).toHaveLength(9);
    for (const { url, token } of requests) {
      const { scopes } = decodeJwt<{
        scopes: { type: string; resource: string; fixed_params: Record<string, string> }[];
      }>(token);
      const pipe = /pipes\/(.+)\.json/.exec(url.pathname)?.[1];
      expect(scopes.map(({ resource }) => resource)).toContain(pipe);
      for (const scope of scopes) {
        expect(scope).toMatchObject({
          type: 'PIPES:READ',
          fixed_params: {
            org_id: orgId,
            user_id: adaId,
            api_keys: `sha256:${'a'.repeat(64)}`,
            time_zone: TIME_ZONE,
            year_start: '2026-01-01 00:00:00',
            year_end: '2027-01-01 00:00:00',
          },
        });
      }
    }
  });

  it('starts one build when several tabs sign in together', async () => {
    stubTinybird(YEAR);
    const { t, ada } = await seed();
    expect(await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE })).toBe('started');
    expect(await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE })).toBe('kept');
    const scheduled = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
    expect(scheduled).toHaveLength(1);
    expect(await recaps(t)).toHaveLength(1);
    await runBuilds(t);
  });

  it('marks a quiet year empty and looks again a day later', async () => {
    stubTinybird({ ...YEAR, agent_recap_activity: [] });
    const { t, ada } = await seed();
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(t);
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'empty' });

    stubTinybird(YEAR);
    await t.run(async (ctx) => {
      const recap = (await ctx.db.query('yearRecaps').first())!;
      await ctx.db.patch(recap._id, { requestedAt: Date.now() - 23 * HOUR_MS });
    });
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'empty' });
    vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(t);
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'ready' });
  });

  it('stops building before the history sweep reaches the recap year', async () => {
    // Sweeps run on Sundays. The last one before builds stop must still leave January 1 alone.
    const lastBuild = new Date(RECAP_BUILDS_UNTIL - 1);
    const lastSweep = lastBuild.getTime() - lastBuild.getUTCDay() * 24 * HOUR_MS;
    expect(agentAnalyticsDayBounds(lastSweep).oldestDay <= `${RECAP_YEAR}-01-01`).toBe(true);

    stubTinybird(YEAR);
    vi.setSystemTime(RECAP_BUILDS_UNTIL);
    const { t, ada, adaId, orgId } = await seed();
    const ask = () => ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE, retry: true });
    expect(await ask()).toBe('closed');
    expect(await recaps(t)).toEqual([]);

    // A build that began in time may finish, but one that failed or stalled is over.
    const recap = { orgId, userId: adaId, year: RECAP_YEAR, timeZone: TIME_ZONE };
    const recapId = await t.run((ctx) =>
      ctx.db.insert('yearRecaps', { ...recap, status: 'building', requestedAt: Date.now() - 1 }),
    );
    expect(await ask()).toBe('kept');
    vi.setSystemTime(RECAP_BUILDS_UNTIL + HOUR_MS);
    expect(await ask()).toBe('closed');
    await t.run((ctx) => ctx.db.patch(recapId, { status: 'failed' }));
    expect(await ask()).toBe('closed');
  });

  it('limits how often one person can ask for another build', async () => {
    const requests = stubTinybird({ ...YEAR, agent_recap_activity: [] });
    const { t, ada } = await seed();
    for (let ask = 0; ask < 15; ask++) {
      await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE, retry: true });
      await runBuilds(t);
      vi.setSystemTime(Date.now() + 2 * MINUTE_MS);
    }
    expect(requests).toHaveLength(10 * 9);
  });

  it('refuses a time zone it cannot use instead of guessing one', async () => {
    const { t, ada } = await seed();
    await expect(ada.mutation(api.recap.ensure, { timeZone: 'Mars/Olympus' })).rejects.toThrow(
      'time zone',
    );
    expect(await recaps(t)).toEqual([]);
  });
});

describe('building for everyone who has no recap when the year is over', () => {
  const FIRST_RUN = Date.UTC(2027, 0, 2, 12);
  const LAST_RUN = Date.UTC(2027, 0, 2, 21);
  const run = async (t: ConvexTest) => {
    await t.mutation(internal.recap.buildMissing, {});
    await runBuilds(t);
  };

  it('uses UTC for people who never came and leaves finished recaps alone', async () => {
    stubTinybird(YEAR);
    const { t, ada, bob } = await seed();
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(t);
    const before = await ada.query(api.recap.get);

    const requests = stubTinybird(YEAR);
    vi.setSystemTime(FIRST_RUN);
    await run(t);
    expect(requests).toHaveLength(9);
    expect(await bob.query(api.recap.get)).toMatchObject({ status: 'ready', timeZone: 'UTC' });
    expect(await ada.query(api.recap.get)).toEqual(before);

    vi.setSystemTime(RECAP_BUILDS_UNTIL + HOUR_MS);
    expect(await bob.mutation(api.recap.ensure, { timeZone: TIME_ZONE })).toBe('kept');
  });

  it('tries failed recaps again in the time zone the person gave', async () => {
    const { t, ada, adaId, orgId } = await seed();
    await t.run((ctx) =>
      ctx.db.insert('yearRecaps', {
        orgId,
        userId: adaId,
        year: RECAP_YEAR,
        timeZone: TIME_ZONE,
        status: 'failed',
        requestedAt: FIRST_RUN,
      }),
    );
    stubTinybird(YEAR);
    vi.setSystemTime(LAST_RUN);
    await run(t);
    expect(await ada.query(api.recap.get)).toMatchObject({ status: 'ready', timeZone: TIME_ZONE });
    expect(await recaps(t)).toHaveLength(2);
  });

  it('reaches everyone, a few people at a time, and skips those who cannot have one', async () => {
    const requests = stubTinybird(YEAR);
    const { t, orgId } = await seed();
    await t.run(async (ctx) => {
      for (let index = 0; index < 25; index++) {
        const userId = await ctx.db.insert('users', {
          tokenIdentifier: `person-${index}`,
          email: `person-${index}@example.com`,
          enabled: index !== 0,
          orgId,
        });
        await ctx.db.insert('organizationMembers', {
          orgId,
          userId,
          role: 'member',
          status: index === 1 ? 'removed' : 'active',
        });
      }
    });
    vi.setSystemTime(FIRST_RUN);
    await t.mutation(internal.recap.buildMissing, {});
    // The first ten include one disabled account and one former member.
    expect(await recaps(t)).toHaveLength(8);
    await runBuilds(t);
    const built = await recaps(t);
    expect(built).toHaveLength(25);
    expect(built.every(({ status }) => status === 'ready')).toBe(true);
    expect(requests).toHaveLength(25 * 9);
  });

  it('looks again at a recap that was empty a moment ago, in case data synced since', async () => {
    stubTinybird({ ...YEAR, agent_recap_activity: [] });
    const { t, ada } = await seed();
    vi.setSystemTime(LAST_RUN - HOUR_MS);
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(t);
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'empty' });

    stubTinybird(YEAR);
    vi.setSystemTime(LAST_RUN);
    await run(t);
    expect(await ada.query(api.recap.get)).toMatchObject({ status: 'ready', timeZone: TIME_ZONE });
  });

  it('spends no time on people who already have one', async () => {
    stubTinybird(YEAR);
    const { t, adaId, orgId } = await seed();
    await t.run(async (ctx) => {
      const bob = (await ctx.db.query('users').collect()).find(({ _id }) => _id !== adaId)!;
      const recap = { orgId, year: RECAP_YEAR, timeZone: TIME_ZONE, requestedAt: NOW };
      for (const userId of [adaId, bob._id]) {
        await ctx.db.insert('yearRecaps', { ...recap, userId, status: 'ready' });
      }
      for (let index = 0; index < 9; index++) {
        const email = `idle-${index}@example.com`;
        await ctx.db.insert('users', { tokenIdentifier: email, email, enabled: false });
      }
    });
    vi.setSystemTime(FIRST_RUN);
    await t.mutation(internal.recap.buildMissing, {});
    const [next] = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
    expect(next?.scheduledTime).toBe(FIRST_RUN);
    await runBuilds(t);
  });

  it('does nothing once builds are over', async () => {
    const { t } = await seed();
    vi.setSystemTime(RECAP_BUILDS_UNTIL);
    await run(t);
    expect(await recaps(t)).toEqual([]);
  });
});

describe('a build that cannot finish', () => {
  const build = async (t: ConvexTest, recapId: Id<'yearRecaps'>, attempt: number) => {
    const recap = await t.run((ctx) => ctx.db.get(recapId));
    const result = t.action(internal.recapBuild.build, {
      recapId,
      requestedAt: recap!.requestedAt,
      attempt,
    });
    // Error reporting waits on timers, so keep the clock moving until the action settles.
    let settled = false;
    const settle = () => {
      settled = true;
    };
    result.then(settle, settle);
    while (!settled) await vi.advanceTimersByTimeAsync(50);
    return result;
  };

  async function startBuilding() {
    const seeded = await seed();
    const recapId = await seeded.t.run((ctx) =>
      ctx.db.insert('yearRecaps', {
        orgId: seeded.orgId,
        userId: seeded.adaId,
        year: 2026,
        timeZone: TIME_ZONE,
        status: 'building',
        requestedAt: NOW,
      }),
    );
    return { ...seeded, recapId };
  }

  it('reports the error, tries three times, then lets the person ask again', async () => {
    stubTinybird('down');
    const { t, ada, recapId } = await startBuilding();
    await expect(build(t, recapId, 2)).rejects.toThrow('500');
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'building' });
    await expect(build(t, recapId, 3)).rejects.toThrow('500');
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'failed' });

    stubTinybird(YEAR);
    vi.setSystemTime(NOW + 2 * MINUTE_MS);
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'failed' });
    await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE, retry: true });
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'building' });
    await runBuilds(t);
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'ready' });
  });

  it('does not save over a newer build', async () => {
    stubTinybird({ ...YEAR, agent_recap_activity: [] });
    const { t, ada, recapId } = await startBuilding();
    await t.mutation(internal.recap.finish, {
      recapId,
      requestedAt: NOW - 1,
      outcome: { status: 'empty' },
    });
    expect(await ada.query(api.recap.status)).toMatchObject({ status: 'building' });
  });

  it('reads and saves nothing for an organization being deleted', async () => {
    const requests = stubTinybird(YEAR);
    const { t, orgId, recapId } = await startBuilding();
    await t.run((ctx) => ctx.db.patch(orgId, { deletionStartedAt: NOW }));
    await build(t, recapId, 1);
    expect(requests).toEqual([]);
    expect(await recaps(t)).toMatchObject([{ status: 'building' }]);
  });
});

describe('deleting an API key', () => {
  const API_USE = [{ top_model: 'gpt-6.2-sol', requests: 3, total_tokens: 9, cost_usd: 1 }];

  async function deleteKey({ t, ada, adaId }: Awaited<ReturnType<typeof seed>>) {
    const keys = await t.run((ctx) => ctx.db.query('apiKeys').collect());
    await ada.mutation(api.apiKeys.remove, { id: keys.find((key) => key.userId === adaId)!._id });
  }

  it('takes API use out of a finished recap and leaves the agents', async () => {
    stubTinybird({ ...YEAR, llm_recap_usage: API_USE });
    const seeded = await seed();
    await seeded.ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(seeded.t);
    expect((await seeded.ada.query(api.recap.get))?.stats?.api).toMatchObject({ requests: 3 });
    await deleteKey(seeded);
    expect(await seeded.ada.query(api.recap.get)).toMatchObject({
      status: 'ready',
      stats: { turns: 4, api: null },
    });
  });

  it('empties a recap that had nothing else', async () => {
    stubTinybird({ ...YEAR, agent_recap_activity: [], llm_recap_usage: API_USE });
    const seeded = await seed();
    await seeded.ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    await runBuilds(seeded.t);
    await deleteKey(seeded);
    const recap = await seeded.ada.query(api.recap.get);
    expect(recap?.status).toBe('empty');
    expect(recap?.stats).toBeUndefined();
  });

  it('restarts a running build without the key', async () => {
    const requests = stubTinybird(YEAR);
    const seeded = await seed();
    await seeded.ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
    // In the same millisecond, the first build must still not be taken for the second.
    await deleteKey(seeded);
    await runBuilds(seeded.t);
    expect(requests).toHaveLength(9);
    const { scopes } = decodeJwt<{ scopes: { fixed_params: Record<string, string> }[] }>(
      requests[0]!.token,
    );
    expect(scopes[0]?.fixed_params.api_keys).toBe('__NO_KEYS__');
    expect(await seeded.ada.query(api.recap.status)).toMatchObject({ status: 'ready' });
  });
});

it('does not restart a build for a deleted key once builds are over', async () => {
  const requests = stubTinybird(YEAR);
  const { t, ada, adaId } = await seed();
  vi.setSystemTime(RECAP_BUILDS_UNTIL - 1);
  await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
  vi.setSystemTime(RECAP_BUILDS_UNTIL);
  const keys = await t.run((ctx) => ctx.db.query('apiKeys').collect());
  await ada.mutation(api.apiKeys.remove, { id: keys.find((key) => key.userId === adaId)!._id });
  await runBuilds(t);
  expect(requests).toEqual([]);
  expect(await ada.query(api.recap.status)).toMatchObject({ status: 'failed' });
});

it('remembers the first time a finished recap was opened', async () => {
  stubTinybird(YEAR);
  const { t, ada } = await seed();
  await ada.mutation(api.recap.ensure, { timeZone: TIME_ZONE });
  await ada.mutation(api.recap.markSeen);
  expect(await ada.query(api.recap.status)).toMatchObject({ seen: false });
  await runBuilds(t);
  await ada.mutation(api.recap.markSeen);
  expect(await ada.query(api.recap.status)).toMatchObject({ status: 'ready', seen: true });
});

it('deletes recaps once they are a year old and keeps newer ones', async () => {
  const { t, adaId, bob, orgId } = await seed();
  const DAY_MS = 24 * HOUR_MS;
  await t.run(async (ctx) => {
    const members = await ctx.db.query('organizationMembers').collect();
    const other = members.find(({ userId }) => userId !== adaId)!.userId;
    const recap = { orgId, year: 2026, timeZone: TIME_ZONE, status: 'empty' as const };
    for (let copy = 0; copy < 150; copy++) {
      await ctx.db.insert('yearRecaps', {
        ...recap,
        userId: adaId,
        requestedAt: NOW - 366 * DAY_MS,
      });
    }
    await ctx.db.insert('yearRecaps', { ...recap, userId: other, requestedAt: NOW - 364 * DAY_MS });
  });
  await t.mutation(internal.recap.removeExpired, {});
  await runBuilds(t);
  expect(await recaps(t)).toHaveLength(1);
  expect(await bob.query(api.recap.status)).toMatchObject({ status: 'empty' });
});
