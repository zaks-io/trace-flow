import type { Logger } from '@trace-flow/logging';
import { authenticateCollectorCredential, type CollectorAuthResult } from '@trace-flow/utils';

/** Collector authenticates with this header; the value is the raw Collector Credential secret. */
export const COLLECTOR_SECRET_HEADER = 'X-Trace-Flow-Collector-Secret';

export async function authenticateCollector(
  env: { COLLECTOR_CREDS: KVNamespace },
  secret: string | undefined,
  logger: Logger,
): Promise<CollectorAuthResult> {
  return authenticateCollectorCredential(env.COLLECTOR_CREDS, secret, logger, 'agent_ingest');
}
