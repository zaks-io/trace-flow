import { vi } from 'vitest';
import {
  acceptAgentDeliveryGroup,
  type AgentDeliveryReceipts,
} from '@trace-flow/utils/agent-delivery-acceptance';
import { sha256Hex } from '@trace-flow/utils';
import type { AgentDeliveryReference, AgentDeliveryStagedReference } from '@trace-flow/types';
import type { AgentConsumerService, AgentIngestEnv } from '../context';
import type { CompatibilityPolicy } from '../policy';

export const CONVEX = 'https://convex.test';
export const SECRET = 'valid-collector-secret';
export const ROOT_KEY = btoa('0123456789abcdef'.repeat(2));
export const TEST_NOW = 1_700_000_001_000;

export const POLICY: CompatibilityPolicy = {
  minDesktopVersion: '1.0.0',
  minParserVersion: '1.0.0',
  denylistedVersions: [],
  updatedAt: 1_700_000_000_000,
};

function makeKv(entries: Record<string, string>): KVNamespace {
  return {
    get: async (key: string) => entries[key] ?? null,
  } as unknown as KVNamespace;
}

interface EnvOverrides {
  creds?: Record<string, string>;
  limitSuccess?: boolean;
  queueSend?: ReturnType<typeof vi.fn>;
  deliveryPut?: ReturnType<typeof vi.fn>;
  canAcceptDeliveries?: AgentDeliveryReceipts['canAcceptDeliveries'];
  registerDelivery?: AgentDeliveryReceipts['registerDelivery'];
  getDeliveryReceipt?: AgentDeliveryReceipts['getDeliveryReceipt'];
}

export async function validCredEntries(
  over: Partial<Record<string, unknown>> = {},
): Promise<Record<string, string>> {
  const key = `collector:${await sha256Hex(SECRET)}`;
  return {
    [key]: JSON.stringify({
      orgId: 'org-1',
      userId: 'user-1',
      collectorId: 'collector-1',
      expiresAt: Date.now() + 3_600_000,
      status: 'active',
      createdAt: Date.now(),
      ...over,
    }),
  };
}

export function makeEnv(over: EnvOverrides = {}): {
  env: AgentIngestEnv & { AGENT_CONSUMER: AgentConsumerService & AgentDeliveryReceipts };
  deliveryPut: ReturnType<typeof vi.fn>;
  queueSend: ReturnType<typeof vi.fn>;
  rateLimit: ReturnType<typeof vi.fn>;
  deliveryObjects: Map<string, string>;
} {
  const queueSend = over.queueSend ?? vi.fn(async () => {});
  const rateLimit = vi.fn(async () => ({ success: over.limitSuccess ?? true }));
  const deliveryObjects = new Map<string, string>();
  const receiptsByKey = new Map<
    string,
    { reference: AgentDeliveryStagedReference; revision: number }
  >();
  let nextRevision = 0;
  const canAcceptDeliveries: AgentDeliveryReceipts['canAcceptDeliveries'] =
    over.canAcceptDeliveries ?? vi.fn(async () => true);
  const registerDelivery: AgentDeliveryReceipts['registerDelivery'] =
    over.registerDelivery ??
    vi.fn(async (reference: AgentDeliveryStagedReference) => {
      const existing = receiptsByKey.get(reference.key);
      if (existing) {
        if (JSON.stringify(existing.reference) !== JSON.stringify(reference)) {
          throw new Error('Delivery registration conflict');
        }
        return existing.revision;
      }
      const revision = (nextRevision += 1);
      receiptsByKey.set(reference.key, { reference, revision });
      return revision;
    });
  const deliveryPut =
    over.deliveryPut ??
    vi.fn(async (key: string, value: string) => {
      if (deliveryObjects.has(key)) return null;
      deliveryObjects.set(key, value);
      return { key };
    });
  const deliveries = {
    put: deliveryPut,
    delete: vi.fn(async (key: string) => {
      deliveryObjects.delete(key);
    }),
    get: vi.fn(async (key: string) => {
      const value = deliveryObjects.get(key);
      if (value === undefined) return null;
      return {
        key,
        size: new TextEncoder().encode(value).byteLength,
        text: async () => value,
        json: async () => JSON.parse(value) as unknown,
      };
    }),
  } as unknown as R2Bucket;
  const receipts: AgentDeliveryReceipts = {
    canAcceptDeliveries,
    registerDelivery,
    getDeliveryReceipt:
      over.getDeliveryReceipt ??
      vi.fn(async (key: string) => receiptsByKey.get(key)?.reference ?? null),
  };
  const env = {
    COLLECTOR_CREDS: makeKv(over.creds ?? {}),
    AGENT_DELIVERIES: deliveries,
    AGENT_CONSUMER: {
      ...receipts,
      acceptDeliveries(messages) {
        return acceptAgentDeliveryGroup(
          {
            AGENT_DELIVERIES: deliveries,
            AGENT_QUEUE: { sendBatch: queueSend } as unknown as Queue<AgentDeliveryReference>,
            BODY_ENCRYPTION_ROOT_KEY: ROOT_KEY,
            BODY_ENCRYPTION_KEY_ID: 'v1',
          },
          this,
          messages,
        );
      },
      eraseOrganization: async () => {
        throw new Error('Unexpected erasure');
      },
    },
    AGENT_INGEST_LIMITER: {
      limit: rateLimit,
    } as unknown as RateLimit,
    CONVEX_SITE_URL: CONVEX,
    AGENT_INGEST_SHARED_SECRET: 'shared-secret',
  } satisfies AgentIngestEnv & { AGENT_CONSUMER: AgentConsumerService & AgentDeliveryReceipts };
  return { env, queueSend, rateLimit, deliveryObjects, deliveryPut };
}
