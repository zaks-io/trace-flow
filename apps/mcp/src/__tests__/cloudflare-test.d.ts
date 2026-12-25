/// <reference types="@cloudflare/vitest-plugin/types" />

export {};

declare global {
  namespace Cloudflare {
    interface Env {
      MCP_LIMITER: RateLimit;
      MCP_REGISTRATION_LIMITER: RateLimit;
    }
  }
}
