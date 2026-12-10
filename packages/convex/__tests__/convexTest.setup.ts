import { convexTest, type TestConvex } from 'convex-test';
import type { GenericSchema, SchemaDefinition } from 'convex/server';
import schema from '../schema';
import agent from '@convex-dev/agent/test';
import rateLimiter from '@convex-dev/rate-limiter/test';

const modules = (
  import.meta as ImportMeta & {
    glob: (pattern: string | string[]) => Record<string, () => Promise<unknown>>;
  }
).glob(['../**/*.*s', '!../__tests__/**']);

export type ConvexTest = ReturnType<typeof initConvexTest>;

export function initConvexTest(
  transactionLimits?: Parameters<typeof convexTest>[0]['transactionLimits'],
) {
  const t = convexTest({ schema, modules, transactionLimits });
  agent.register(t);
  const generic = t as unknown as TestConvex<SchemaDefinition<GenericSchema, boolean>>;
  rateLimiter.register(generic);
  return t;
}
