import type {
  QueueMessage,
  LLMTiming,
  LLMTokenUsage,
  LLMError,
  SSEStreamData,
  LLMResponseMetadata,
  LLMResponseMetadataSummary,
  InputMessage,
  ToolExecution,
  SubscriptionTier,
  SentryTraceContext,
} from '@trace-flow/types';
import { extractProviderFromUrl, scrubUrl } from '@trace-flow/utils';
import {
  sanitizeRequestedModel,
  sanitizeResponseMetadata,
  sanitizeSSEStreamData,
} from './queue-boundary';

/**
 * Constructs a queue message for async processing by the consumer worker.
 *
 * The message structure separates concerns:
 * - `request/response` contain basic metadata available immediately
 * - `timing` tracks latency metrics from request initiation to completion
 * - `tokens/error` are parsed from response body when available
 * - `truncated` indicates if response was truncated due to size limits
 *
 * Keeps the caller's model separate from provider response metadata so aliases
 * and requests that fail before a response retain their original attribution.
 *
 * SSE metadata is only included when present (streaming responses), keeping messages compact for non-SSE requests.
 */
export function createQueueMessage(params: {
  requestId: string;
  traceId: string;
  parentSpanId?: string;
  traceFlags?: number;
  traceState?: string;
  baggage?: Record<string, string>;
  operationName?: string;
  apiKey: string;
  targetUrl: string;
  responseStatus: number;
  requestStart: number;
  requestSent: number;
  responseReceived: number;
  firstTokenReceived: number | undefined;
  responseComplete: number;
  latency: number;
  tokens: LLMTokenUsage | undefined;
  requestedModel?: string;
  error: LLMError | undefined;
  truncated?: boolean;
  sseStreamData?: SSEStreamData;
  responseMetadata?: Partial<LLMResponseMetadata> | LLMResponseMetadataSummary;
  receivedAt: number;
  inputMessages?: InputMessage[];
  toolExecutions?: ToolExecution[];
  tier?: SubscriptionTier;
  orgId?: string;
  sentryTraceContext?: SentryTraceContext;
}): QueueMessage {
  const {
    requestId,
    traceId,
    parentSpanId,
    traceFlags,
    traceState,
    baggage,
    operationName,
    apiKey,
    responseStatus,
    requestStart,
    requestSent,
    responseReceived,
    firstTokenReceived,
    responseComplete,
    latency,
    tokens,
    requestedModel,
    error,
    truncated,
    sseStreamData,
    responseMetadata,
    receivedAt,
    inputMessages,
    toolExecutions,
    tier,
    orgId,
    sentryTraceContext,
  } = params;

  const targetUrl = scrubUrl(params.targetUrl);
  const provider = extractProviderFromUrl(targetUrl);
  const safeResponseMetadata = responseMetadata
    ? sanitizeResponseMetadata(responseMetadata)
    : undefined;

  const timing: LLMTiming = {
    requestStart,
    requestSent,
    responseReceived,
    firstTokenReceived,
    responseComplete,
  };

  const isFailedCall = responseStatus >= 400 || error !== undefined;
  const safeRequestedModel = sanitizeRequestedModel(requestedModel);
  const model =
    (operationName === 'decision' ? safeRequestedModel : undefined) ??
    safeResponseMetadata?.model ??
    (isFailedCall ? safeRequestedModel : undefined) ??
    'unknown';

  const queueMessage: QueueMessage = {
    requestId,
    traceId,
    apiKey,
    targetUrl,
    request: {
      id: requestId,
      provider,
      model,
      messages: [],
      timestamp: requestStart,
    },
    response: {
      id: requestId,
      provider,
      status: responseStatus,
      timestamp: responseComplete,
      latency,
    },
    timing,
    tokens,
    error,
    receivedAt,
  };

  if (truncated !== undefined) {
    queueMessage.truncated = truncated;
  }

  if (sseStreamData && sseStreamData.messages.length > 0) {
    queueMessage.sseStreamData = sanitizeSSEStreamData(sseStreamData);
  }

  if (safeResponseMetadata && Object.keys(safeResponseMetadata).length > 0) {
    queueMessage.responseMetadata = safeResponseMetadata;
  }

  if (parentSpanId) {
    queueMessage.parentSpanId = parentSpanId;
  }

  if (traceFlags !== undefined) {
    queueMessage.traceFlags = traceFlags;
  }

  if (traceState) {
    queueMessage.traceState = traceState;
  }

  if (baggage && Object.keys(baggage).length > 0) {
    queueMessage.baggage = baggage;
  }

  if (operationName) {
    queueMessage.operationName = operationName;
  }

  if (sentryTraceContext?.['sentry-trace']) {
    queueMessage.sentry_trace_context = sentryTraceContext;
  }

  if (inputMessages && inputMessages.length > 0) {
    queueMessage.inputMessages = inputMessages;
  }

  if (toolExecutions && toolExecutions.length > 0) {
    queueMessage.toolExecutions = toolExecutions;
  }

  if (tier) {
    queueMessage.tier = tier;
  }

  if (orgId) {
    queueMessage.orgId = orgId;
  }

  return queueMessage;
}
