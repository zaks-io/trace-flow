/// <reference types="@cloudflare/vitest-pool-workers/types" />

import type { DurableObject as RpcDurableObject } from 'cloudflare:workers';
import type { AgentConsumerEnv } from '../context';

declare global {
  namespace Cloudflare {
    interface Env extends AgentConsumerEnv {
      AGENT_DEAD_LETTERS: AgentConsumerEnv['AGENT_DEAD_LETTERS'];
    }
  }
}

declare module 'cloudflare:test' {
  // A local stub can point to a Durable Object that uses a subset of the Worker's bindings.
  function runInDurableObject<O extends DurableObject | RpcDurableObject<unknown>, R>(
    stub: DurableObjectStub<O>,
    callback: (instance: O, state: DurableObjectState) => R | Promise<R>,
  ): Promise<R>;
}
