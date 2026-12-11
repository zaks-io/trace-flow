import type {
  BodyEncryptionConfig,
  EncryptedStoredBodiesPayload,
  StoredBodiesPayload,
  TraceDeliveryBody,
  TraceDeliveryEnvelope,
  TraceDeliveryMessage,
  TraceDeliveryPayload,
} from '@trace-flow/types';
import { buildStoredBodyKey } from '@trace-flow/types';
import {
  buildTraceDeliveryKey,
  encryptStoredBodyPayload,
  TRACE_DELIVERY_PREFIX,
} from '@trace-flow/utils';

interface BodyInput {
  requestId: string;
  requestBody: string;
  responseBody: string;
  truncated: boolean;
  orgId: string;
  encryption: BodyEncryptionConfig;
}

export async function buildTraceDeliveryEnvelope(
  message: TraceDeliveryPayload,
  bodyInput?: BodyInput,
): Promise<TraceDeliveryEnvelope> {
  const body = bodyInput ? await encryptDeliveryBody(bodyInput) : undefined;
  return { version: 1, message, ...(body ? { body } : {}) };
}

const PROVISIONAL_KEY_SEGMENT = '-provisional-';

export function createProvisionalTraceDeliveryKey(namespace: string): string {
  return buildTraceDeliveryKey(
    `${validateNamespace(namespace)}${PROVISIONAL_KEY_SEGMENT}${crypto.randomUUID()}`,
  );
}

export function isProvisionalTraceDeliveryKey(key: string, namespace: string): boolean {
  return key.startsWith(
    `${TRACE_DELIVERY_PREFIX}${validateNamespace(namespace)}${PROVISIONAL_KEY_SEGMENT}`,
  );
}

export function isProvisionalTraceDeliveryObject(
  object: Pick<R2Object, 'key' | 'customMetadata'>,
  namespace: string,
): boolean {
  return (
    object.customMetadata?.provisional === '1' ||
    isProvisionalTraceDeliveryKey(object.key, namespace)
  );
}

export async function persistTraceDelivery(
  storage: R2Bucket,
  envelope: TraceDeliveryEnvelope,
  namespace: string,
): Promise<string> {
  const key = buildTraceDeliveryKey(`${validateNamespace(namespace)}-${crypto.randomUUID()}`);
  const stored = await storage.put(key, JSON.stringify(envelope), {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/json' },
  });
  if (!stored) throw new Error(`Trace delivery key collision: ${key}`);
  return key;
}

export async function persistProvisionalTraceDelivery(
  storage: R2Bucket,
  envelope: TraceDeliveryEnvelope,
  namespace: string,
  key: string,
  orgId: string,
): Promise<string> {
  if (!isProvisionalTraceDeliveryKey(key, namespace)) {
    throw new Error(`Invalid provisional trace delivery key for namespace: ${key}`);
  }
  if (!orgId) {
    throw new Error('Provisional trace delivery requires a non-empty organization ID');
  }
  const stored = await storage.put(key, JSON.stringify(envelope), {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { provisional: '1', orgId },
  });
  if (!stored) throw new Error(`Trace delivery key collision: ${key}`);
  return key;
}

export async function enqueueTraceDelivery(
  queue: Queue<TraceDeliveryMessage>,
  key: string,
  message: TraceDeliveryPayload,
): Promise<void> {
  await queue.send({
    type: 'delivery',
    key,
    ...(message.sentry_trace_context ? { sentry_trace_context: message.sentry_trace_context } : {}),
  });
}

export function validateNamespace(namespace: string): string {
  if (typeof namespace !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(namespace)) {
    throw new Error('Trace delivery namespace must be a non-empty path-safe identifier');
  }
  return namespace;
}

async function encryptDeliveryBody(input: BodyInput): Promise<TraceDeliveryBody> {
  if (!input.encryption.rootKeyBase64) {
    throw new Error('Body encryption root key is required');
  }
  const key = buildStoredBodyKey(input.requestId);
  const plaintext: StoredBodiesPayload = {
    requestBody: input.requestBody,
    responseBody: input.responseBody,
    ...(input.truncated ? { truncated: true } : {}),
  };
  const encryptedPayload: EncryptedStoredBodiesPayload = await encryptStoredBodyPayload(
    JSON.stringify(plaintext),
    {
      rootKeyBase64: input.encryption.rootKeyBase64,
      keyId: input.encryption.keyId,
      orgId: input.orgId,
      objectKey: key,
    },
  );
  return { key, encryptedPayload, orgId: input.orgId };
}
