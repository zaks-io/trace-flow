import type {
  InputMessage,
  LLMError,
  LLMResponseMetadataSummary,
  LLMTokenUsage,
  SSEStreamData,
} from '@trace-flow/types';
import type { ProviderId, ProviderTokenSchema } from '../types';

/**
 * A single parsed Server-Sent Events frame. Mirrors the `Event` shape emitted by
 * `eventsource-parser`'s `onEvent` callback — only the bits providers actually
 * use to drive their SSE event handler.
 */
export interface ParsedSSEEvent {
  event?: string;
  data: string;
}

/**
 * Optional context for `parseResponseMetadata`. `targetUrl` lets providers fall
 * back to URL-path parsing when the response body lacks the model field —
 * Gemini's `embedContent` and `batchEmbedContents` responses don't include
 * `modelVersion`, so Google's adapter recovers it from the path. `operationName`
 * selects native decision accounting on OpenRouter's non-chat endpoints.
 */
export interface ResponseMetadataContext {
  targetUrl: string;
  operationName?: string;
}

/**
 * The deep module a Provider becomes. One adapter per provider lives under
 * `packages/llm-providers/src/providers/`; callers route through
 * `getProvider(id)` rather than switching on `ProviderId`.
 *
 * Every Provider owns the full per-provider shape: routing config, token schema,
 * request-body parsing, response metadata + token extraction (whole-body and
 * streaming), and SSE event handling. Per-provider quirks (Google's URL fallback
 * for embed-shaped responses) live inside the adapter, not at call sites.
 */
export interface Provider {
  readonly id: ProviderId;
  readonly baseUrl: string;
  readonly tokenSchema: ProviderTokenSchema;

  parseRequestBody(body: string, ctx?: ResponseMetadataContext): InputMessage[] | null;
  parseResponseMetadata(
    body: string,
    ctx?: ResponseMetadataContext,
  ): LLMResponseMetadataSummary | undefined;
  parseResponseTokenUsage(body: string, ctx?: ResponseMetadataContext): LLMTokenUsage | undefined;

  handleSSEEvent(event: ParsedSSEEvent, timestamp: number, state: SSEStreamData): void;
  aggregateSSETokens(streamData: SSEStreamData): LLMTokenUsage | undefined;
  /** Error for a 2xx stream that reached EOF: an in-stream provider error, or a
   *  missing terminal event where the provider's protocol guarantees one. */
  findStreamFailure(streamData: SSEStreamData): LLMError | undefined;
}

/**
 * The output of `resolveRoute(path)`. `provider` is the full Provider adapter
 * — proxy code reaches for `route.provider.handleSSEEvent`, `route.provider.id`,
 * etc., without switching on `ProviderId`.
 */
export interface ResolvedRoute {
  provider: Provider;
  targetUrl: string;
}
