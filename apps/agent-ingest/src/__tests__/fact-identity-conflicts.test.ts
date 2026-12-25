import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import {
  AGENT_FACT_IDENTITY_METADATA,
  AGENT_QUEUE_FACT_CATEGORIES,
  type AgentDeliveryReference,
  type AgentIngestQueueFacts,
  type AgentIngestQueueMessage,
} from '@trace-flow/types';
import { loadAgentDelivery } from '@trace-flow/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentIngestEnv } from '../context';
import {
  AgentFactIdentityConflictError,
  normalizeAgentFactIdentities,
} from '../fact-identity-conflicts';
import { app } from '../index';
import { __resetPolicyCache } from '../policy';
import { envelope, facts, messageFact, toolEventFact } from './factories';

import {
  makeEnv as makeHandlerEnv,
  validCredEntries,
  SECRET,
  ROOT_KEY,
  CONVEX,
} from './handler-fixture';

const INGEST_URL = 'https://ingest.test/v1/ingest';

const IDENTITY_FIELDS = Object.fromEntries(
  AGENT_QUEUE_FACT_CATEGORIES.map((category) => [
    category,
    AGENT_FACT_IDENTITY_METADATA[category].identityField,
  ]),
);

async function makeEnv() {
  const registerDelivery = vi.fn(async () => 1);
  return {
    ...makeHandlerEnv({ creds: await validCredEntries(), registerDelivery }),
    registerDelivery,
  };
}

function conflictOf(queueFacts: AgentIngestQueueFacts): AgentFactIdentityConflictError {
  try {
    normalizeAgentFactIdentities(queueFacts);
  } catch (err) {
    if (err instanceof AgentFactIdentityConflictError) return err;
    throw err;
  }
  throw new Error('expected an identity conflict');
}

async function post(env: AgentIngestEnv, body: unknown): Promise<Response> {
  const request = new Request(INGEST_URL, {
    method: 'POST',
    headers: {
      'X-Trace-Flow-Collector-Secret': SECRET,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const context = createExecutionContext();
  const response = await app.fetch(request, env, context);
  await waitOnExecutionContext(context);
  return response;
}

function acceptAllClaims(): ReturnType<typeof vi.fn> {
  const claim = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'GET') {
      return Response.json({
        minDesktopVersion: '1.0.0',
        minParserVersion: '1.0.0',
        denylistedVersions: [],
        updatedAt: Date.now(),
      });
    }
    claim();
    const { sessionPks } = await request.json<{ sessionPks: string[] }>();
    return Response.json({
      results: sessionPks.map((sessionPk) => ({
        sessionPk,
        status: 'claimed',
        ownerUserId: 'user-1',
      })),
    });
  });
  return claim;
}

async function firstQueued(
  env: AgentIngestEnv,
  queueSend: ReturnType<typeof vi.fn>,
): Promise<AgentIngestQueueMessage> {
  const reference = (queueSend.mock.calls[0]![0] as { body: AgentDeliveryReference }[])[0]!.body;
  return loadAgentDelivery({
    storage: env.AGENT_DELIVERIES,
    reference,
    encryption: { rootKeyBase64: ROOT_KEY },
    now: reference.created_at,
  });
}

describe('generated fact identity conflicts', () => {
  beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_001_000);
    await __resetPolicyCache({ CONVEX_SITE_URL: CONVEX }, INGEST_URL);
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(Object.entries(IDENTITY_FIELDS))(
    'detects conflicts using the %s natural identity',
    (category, identityField) => {
      const queueFacts = Object.fromEntries(
        Object.keys(IDENTITY_FIELDS).map((key) => [key, []]),
      ) as unknown as AgentIngestQueueFacts;
      const fact = { session_pk: 'session-1', [identityField]: 'fact-1', value: 'first' };
      (queueFacts[category as keyof AgentIngestQueueFacts] as unknown[]).push(fact, {
        ...fact,
        value: 'second',
      });

      expect(conflictOf(queueFacts).category).toBe(category);
    },
  );

  it('rejects conflicting values before ownership or delivery state', async () => {
    const claim = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const request = new Request(input);
      if (request.method === 'GET') {
        return Response.json({
          minDesktopVersion: '1.0.0',
          minParserVersion: '1.0.0',
          denylistedVersions: [],
          updatedAt: Date.now(),
        });
      }
      claim();
      throw new Error('ownership must not be claimed');
    });
    const { env, deliveryPut, registerDelivery, queueSend } = await makeEnv();
    const original = messageFact();
    const body = envelope({
      facts: facts({ messages: [original, { ...original, output_tokens: 21 }] }),
    });

    const response = await post(env, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_envelope',
      reason: 'fact_identity_conflict',
      category: 'messages',
      vendor_session_ids: ['vsid-1'],
    });
    expect(claim).not.toHaveBeenCalled();
    expect(deliveryPut).not.toHaveBeenCalled();
    expect(registerDelivery).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();
  });

  it('collapses exact duplicates before delivery', async () => {
    acceptAllClaims();
    const { env, queueSend, deliveryObjects } = await makeEnv();
    const duplicate = messageFact();

    const response = await post(
      env,
      envelope({ facts: facts({ messages: [duplicate, { ...duplicate }] }) }),
    );

    expect(response.status).toBe(202);
    const queued = await firstQueued(env, queueSend);
    expect(deliveryObjects.size).toBe(2);
    expect(queued.facts.messages).toHaveLength(1);
  });

  it('202s a compact_boundary re-append that repeats ids at later positions', async () => {
    acceptAllClaims();
    const { env, queueSend } = await makeEnv();
    const message = messageFact({ turn_index: 3 });
    const tool = toolEventFact({ source_block_index: 1 });
    const body = envelope({
      facts: facts({
        messages: [message, { ...message, turn_index: 40 }],
        tool_events: [tool, { ...tool, source_block_index: 6 }],
      }),
    });

    const response = await post(env, body);

    expect(response.status).toBe(202);
    const queued = await firstQueued(env, queueSend);
    expect(queued.facts.messages.map((fact) => fact.turn_index)).toEqual([3]);
    expect(queued.facts.tool_events.map((fact) => fact.source_block_index)).toEqual([1]);
  });

  it('400s a genuine conflict naming only the affected vendor session', async () => {
    const claim = acceptAllClaims();
    const { env, queueSend } = await makeEnv();
    const tool = toolEventFact({ vendor_session_id: 'vsid-bad' });
    const body = envelope({
      facts: facts({
        tool_events: [tool, { ...tool, source_block_index: 2, status: 'failure' }],
      }),
    });

    const response = await post(env, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_envelope',
      reason: 'fact_identity_conflict',
      category: 'tool_events',
      vendor_session_ids: ['vsid-bad'],
    });
    expect(claim).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();
  });
});
