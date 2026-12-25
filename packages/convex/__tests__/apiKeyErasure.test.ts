import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyticsKeyId } from '@trace-flow/utils';
import { internal } from '../_generated/api';
import {
  buildApiKeyTraceDeleteConditions,
  LLM_API_KEY_DATASOURCES,
} from '../integrations/tinybird';
import { initConvexTest } from './convexTest.setup';
import { seedOrganizationMembership } from './organizationMembership.setup';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Answers Tinybird's delete endpoint with a job receipt and its job endpoint with a finished job,
// recording the datasource and condition of each delete. Deletes for `failing` datasources fail.
function stubTinybird(failing: (datasource: string) => boolean = () => false) {
  const deletes: { datasource: string; condition: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const deleteMatch = /^\/v0\/datasources\/(\w+)\/delete$/.exec(url.pathname);
      if (deleteMatch) {
        deletes.push({
          datasource: deleteMatch[1]!,
          condition: new URLSearchParams(String(init?.body)).get('delete_condition')!,
        });
        if (failing(deleteMatch[1]!)) return new Response(null, { status: 500 });
        return Response.json({ job_id: `job-${deletes.length}` });
      }
      const jobId = url.pathname.split('/').pop();
      return Response.json({ job_id: jobId, status: 'done' });
    }),
  );
  return deletes;
}

describe('API key analytics erasure', () => {
  it('deletes only the LLM trace rows of the removed key', async () => {
    const keyId = await analyticsKeyId('removed-key');
    const deletes = stubTinybird();
    const t = initConvexTest();

    await t.action(internal.integrations.tinybird.deleteApiKeyTraces, { analyticsKeyId: keyId });

    expect(deletes.map((entry) => entry.datasource).sort()).toEqual(
      [...LLM_API_KEY_DATASOURCES].sort(),
    );
    expect(deletes.every((entry) => entry.condition.endsWith(`IN ('${keyId}')`))).toBe(true);
  });

  it('keeps the pending record until the final pass succeeds, including on a retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { t, orgId } = await seedOrganizationMembership();
    const keyId = await analyticsKeyId('removed-key');
    const erasureId = await t.run((ctx) =>
      ctx.db.insert('apiKeyErasures', {
        orgId,
        analyticsKeyId: keyId,
        createdAt: 1,
        secondPassAt: 1 + 60 * 60_000,
      }),
    );
    const erase = internal.integrations.tinybird.deleteApiKeyTraces;
    const args = { analyticsKeyId: keyId, erasureId };
    const pending = () => t.query(internal.apiKeys.listPendingErasuresByOrgId, { orgId });
    stubTinybird();
    await t.action(erase, { ...args, pass: 'initial' });
    expect(await pending()).toEqual([keyId]);

    stubTinybird((datasource) => datasource === 'trace_filter_options');
    await expect(t.action(erase, { ...args, pass: 'final' })).rejects.toThrow('incomplete');
    const [retry] = await t.run(async (ctx) =>
      (await ctx.db.system.query('_scheduled_functions').collect()).map((job) => job.args[0]),
    );
    expect(retry).toEqual({
      ...args,
      pass: 'final',
      attempt: 2,
      datasources: ['trace_filter_options'],
    });
    await expect(t.action(erase, { ...retry, attempt: 5 })).rejects.toThrow('incomplete');
    expect(await pending()).toEqual([keyId]);

    stubTinybird();
    await t.action(erase, retry);
    expect(await pending()).toEqual([]);
    await expect(t.action(erase, { ...args, pass: 'final' })).resolves.toBeNull();
  });

  it('refuses an identifier that is not an analytics key id', async () => {
    const deletes = stubTinybird();
    const t = initConvexTest();

    expect(buildApiKeyTraceDeleteConditions(['raw-api-key'])).toEqual([]);
    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, {
        analyticsKeyId: 'raw-api-key',
      }),
    ).rejects.toThrow('Invalid analytics key id');
    expect(deletes).toEqual([]);
  });

  it('retries a failed erasure with backoff until its last attempt', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const keyId = await analyticsKeyId('removed-key');
    stubTinybird(() => true);
    const t = initConvexTest();
    const retries = () =>
      t.run(async (ctx) =>
        (await ctx.db.system.query('_scheduled_functions').collect())
          .filter((job) => job.name.includes('deleteApiKeyTraces'))
          .map((job) => job.args[0]),
      );

    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, { analyticsKeyId: keyId }),
    ).rejects.toThrow('API key analytics erasure incomplete');
    expect(await retries()).toEqual([
      { analyticsKeyId: keyId, attempt: 2, datasources: [...LLM_API_KEY_DATASOURCES] },
    ]);

    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, {
        analyticsKeyId: keyId,
        attempt: 5,
      }),
    ).rejects.toThrow('API key analytics erasure incomplete');
    expect(await retries()).toHaveLength(1);
  });

  it('retries only the datasources whose delete failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const keyId = await analyticsKeyId('removed-key');
    const deletes = stubTinybird((datasource) => datasource === 'trace_filter_options');
    const t = initConvexTest();

    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, { analyticsKeyId: keyId }),
    ).rejects.toThrow('API key analytics erasure incomplete: trace_filter_options');
    const [retry] = await t.run(async (ctx) =>
      (await ctx.db.system.query('_scheduled_functions').collect()).map((job) => job.args[0]),
    );
    expect(retry).toEqual({
      analyticsKeyId: keyId,
      attempt: 2,
      datasources: ['trace_filter_options'],
    });

    deletes.length = 0;
    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, retry),
    ).rejects.toThrow();
    expect(deletes.map((entry) => entry.datasource)).toEqual(['trace_filter_options']);
  });

  it('refuses a retry that names a datasource outside the API key datasources', async () => {
    const deletes = stubTinybird();
    const t = initConvexTest();

    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, {
        analyticsKeyId: await analyticsKeyId('removed-key'),
        datasources: ['agent_sessions'],
      }),
    ).rejects.toThrow('Unknown API key datasources: agent_sessions');
    expect(deletes).toEqual([]);
  });
});
