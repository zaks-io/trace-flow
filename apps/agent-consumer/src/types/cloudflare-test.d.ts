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
  // Durable Objects declare narrow env interfaces, which the default `DurableObject<Cloudflare.Env>`
  // constraint rejects because `env` is protected. The stub still types the instance.
  function runInDurableObject<O extends DurableObject | RpcDurableObject<unknown>, R>(
    stub: DurableObjectStub<O>,
    callback: (instance: O, state: DurableObjectState) => R | Promise<R>,
  ): Promise<R>;
}
