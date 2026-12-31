import { describe, expect, it } from 'vitest';
import {
  factContentHash,
  loadDeliveryRows,
  priceDelivery,
  storeDeliveryRows,
  versionDeliveryRows,
} from '../delivery-rows';
import { emptyQueueFacts, messageFact, queueMessage } from './factories';
import { makeKv } from './harness';

const encryptionKey = btoa('a'.repeat(32));

function memoryStorage() {
  const objects = new Map<string, string>();
  const bucket = {
    async put(key: string, value: string) {
      objects.set(key, value);
      return { key };
    },
    async get(key: string) {
      const text = objects.get(key);
      return text === undefined
        ? null
        : {
            size: new TextEncoder().encode(text).byteLength,
            async json() {
              return JSON.parse(text);
            },
          };
    },
  } as unknown as R2Bucket;
  return { objects, env: { AGENT_DELIVERIES: bucket, BODY_ENCRYPTION_ROOT_KEY: encryptionKey } };
}

describe('priced delivery persistence', () => {
  it('collapses identical identities but rejects conflicting values within one revision', async () => {
    const { kv } = makeKv({});
    const fact = messageFact();
    const message = queueMessage({ facts: { ...emptyQueueFacts(), messages: [fact, fact] } });
    const result = await priceDelivery(message, 17, Date.now() + 60_000, kv);
    expect(result.rows.messages).toHaveLength(1);
    expect(result.rows.messages[0]).toMatchObject({ DeliverySequence: 17 });
    message.facts.messages[1] = { ...fact, output_tokens: fact.output_tokens + 1 };
    await expect(priceDelivery(message, 17, Date.now() + 60_000, kv)).rejects.toThrow(
      'Conflicting messages identities',
    );
  });

  it('accepts facts without the optional review attribution array', async () => {
    const { kv } = makeKv({});
    const body = queueMessage();
    delete (body.facts as Partial<typeof body.facts>).review_unit_attributions;
    const result = await priceDelivery(body, 1, Date.now() + 60_000, kv);
    expect(result.rows.messages).toHaveLength(1);
    expect(result.rows.review_unit_attributions).toEqual([]);
  });

  it('preserves the priced value across retries and binds ciphertext to tenant, key and revision', async () => {
    const { kv } = makeKv({});
    const delivery = await priceDelivery(queueMessage(), 12, Date.now() + 60_000, kv);
    const { objects, env } = memoryStorage();
    const key = 'agent-delivery-rows/test';
    const sha256 = await storeDeliveryRows(env, key, delivery);
    const expected = { orgId: delivery.orgId, revision: 12, expiresAt: delivery.expiresAt, sha256 };
    expect(objects.get(key)).not.toContain('input_tokens');
    expect(await loadDeliveryRows(env, key, expected)).toEqual(delivery);
    await expect(loadDeliveryRows(env, key, { ...expected, revision: 13 })).rejects.toThrow(
      'contract mismatch',
    );
    await expect(
      loadDeliveryRows(env, key, { ...expected, orgId: 'another-org' }),
    ).rejects.toThrow();
    objects.set('agent-delivery-rows/other', objects.get(key)!);
    await expect(loadDeliveryRows(env, 'agent-delivery-rows/other', expected)).rejects.toThrow();
  });

  it('rejects expired data before reading the stored body', async () => {
    const { env } = memoryStorage();
    await expect(
      loadDeliveryRows(env, 'missing', {
        orgId: 'org',
        revision: 1,
        expiresAt: Date.now() - 1,
        sha256: 'a'.repeat(64),
      }),
    ).rejects.toThrow('expired');
  });

  it('versions delivery rows and validates tenant, identity, and partition day', async () => {
    const { kv } = makeKv({});
    const source = await priceDelivery(queueMessage(), 1, Date.now() + 60_000, kv);
    const row = source.rows.messages[0] as Record<string, unknown>;
    const contract = { orgId: source.orgId, revision: 27, expiresAt: source.expiresAt };

    const versioned = await versionDeliveryRows(
      {
        ...source.rows,
        messages: [
          row,
          {
            ...Object.fromEntries(Object.entries(row).reverse()),
            ContentHash: 'f'.repeat(64),
            IngestedAt: '2026-09-13 00:00:00.000',
          },
        ],
      },
      contract,
    );
    expect(versioned.rows.messages).toHaveLength(1);
    expect(versioned.rows.messages[0]).toMatchObject({
      DeliverySequence: 27,
      IsDeleted: 0,
      ContentHash: row.ContentHash,
    });
    expect(await factContentHash({ ...row, IsDeleted: 1 })).not.toEqual(row.ContentHash);

    await expect(
      versionDeliveryRows(
        {
          ...source.rows,
          messages: [{ ...row, OrgId: 'another-org' }],
        },
        contract,
      ),
    ).rejects.toThrow('row organization');
    await expect(
      versionDeliveryRows(
        {
          ...source.rows,
          messages: [{ ...row, message_pk: '' }],
        },
        contract,
      ),
    ).rejects.toThrow('row identity');
    await expect(
      versionDeliveryRows(
        {
          ...source.rows,
          messages: [{ ...row, EventAt: 'not-a-day' }],
        },
        contract,
      ),
    ).rejects.toThrow('invalid EventAt');
  });

  it('rejects conflicting delivery rows with the same identity', async () => {
    const { kv } = makeKv({});
    const source = await priceDelivery(queueMessage(), 1, Date.now() + 60_000, kv);
    const row = source.rows.messages[0] as Record<string, unknown>;

    await expect(
      versionDeliveryRows(
        {
          ...source.rows,
          messages: [row, { ...row, cost_usd: 123 }],
        },
        {
          orgId: source.orgId,
          revision: 2,
          expiresAt: source.expiresAt,
        },
      ),
    ).rejects.toThrow('Conflicting messages identities');
  });
});
