import type { LogRecord } from '@trace-flow/logging';
import { vi } from 'vitest';

export const axiomBindings = {
  AXIOM_TOKEN: 'test-token',
  AXIOM_DATASET: 'cloudflare',
  AXIOM_DOMAIN: 'axiom.test',
  SENTRY_ENVIRONMENT: 'prod',
};

export function captureAxiomRecords(): LogRecord[] {
  const records: LogRecord[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (input !== 'https://axiom.test/v1/datasets/cloudflare/ingest')
      throw new Error('Unexpected outgoing fetch');
    records.push(...(JSON.parse(String(init?.body)) as LogRecord[]));
    return new Response(null, { status: 200 });
  });
  return records;
}

export function enableAxiom(instance: unknown): void {
  const target = instance as { env: Record<string, unknown> };
  target.env = { ...target.env, ...axiomBindings };
}
