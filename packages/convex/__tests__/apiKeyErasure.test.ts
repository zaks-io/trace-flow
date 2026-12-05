import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyticsKeyId } from '@trace-flow/utils';
import { internal } from '../_generated/api';
import {
  buildApiKeyTraceDeleteConditions,
  LLM_API_KEY_DATASOURCES,
} from '../integrations/tinybird';
import { initConvexTest } from './convexTest.setup';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Answers Tinybird's delete endpoint with a job receipt and its job endpoint with a finished job,
// recording the datasource and condition of each delete.
function stubTinybird(deleteStatus = 200) {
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
        if (deleteStatus !== 200) return new Response(null, { status: deleteStatus });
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
    stubTinybird(500);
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
    expect(await retries()).toEqual([{ analyticsKeyId: keyId, attempt: 2 }]);

    await expect(
      t.action(internal.integrations.tinybird.deleteApiKeyTraces, {
        analyticsKeyId: keyId,
        attempt: 5,
      }),
    ).rejects.toThrow('API key analytics erasure incomplete');
    expect(await retries()).toHaveLength(1);
  });
});
