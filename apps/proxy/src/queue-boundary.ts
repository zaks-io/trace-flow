import {
  MAX_SSE_CONTENT_BLOCKS_PER_MESSAGE,
  MAX_SSE_EVENTS_PER_MESSAGE,
  MAX_SSE_MESSAGES,
  boundedSSEMetadataValue,
} from '@trace-flow/llm-providers';
import { redactText } from '@trace-flow/utils';
import type {
  AnthropicContentBlock,
  LLMResponseMetadata,
  LLMResponseMetadataSummary,
  SSEMessage,
  SSEStreamData,
} from '@trace-flow/types';

const MAX_REQUESTED_MODEL_LENGTH = 128;
const REQUESTED_MODEL_PATTERN = /^~?[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const URL_USERINFO_PATTERN = /:[^/@]*@/;
const IPV6_SEGMENT_PATTERN =
  /(?:^|[^A-Za-z0-9])[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){3,}(?:$|[^A-Za-z0-9])/i;
const UUID_PATTERN =
  /(?:^|[^A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:$|[^A-Za-z0-9])/i;
const AWS_SECRET_ACCESS_KEY_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9/+]{40}$/;
const IBAN_PATTERN = /(?:^|[^A-Za-z0-9])[A-Z]{2}\d{2}[A-Z0-9]{11,30}(?:$|[^A-Za-z0-9])/;
const SECRET_LIKE_MODEL_PATTERNS = [
  UUID_PATTERN,
  IPV6_SEGMENT_PATTERN,
  IBAN_PATTERN,
  /(?:^|[^A-Za-z0-9])sk[-_][A-Za-z0-9_-]{8,}/i,
  /(?:^|[^A-Za-z0-9])[pr]k[-_](?:live|test)[-_][A-Za-z0-9_-]{12,}/i,
  /(?:^|[^A-Za-z0-9])whsec_[A-Za-z0-9_-]{16,}/i,
  /(?:^|[^A-Za-z0-9])tfc?_[A-Za-z0-9_-]{12,}/i,
  /(?:^|[^A-Za-z0-9])gsk_[A-Za-z0-9_-]{16,}/i,
  /(?:^|[^A-Za-z0-9])xai-[A-Za-z0-9_-]{16,}/i,
  /(?:^|[^A-Za-z0-9])r8_[A-Za-z0-9_-]{16,}/i,
  /(?:^|[^A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}/i,
  /(?:^|[^A-Za-z0-9])SG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(?:^|[^A-Za-z0-9])npm_[A-Za-z0-9]{20,}/,
  /(?:^|[^A-Za-z0-9])pypi-[A-Za-z0-9_-]{20,}/i,
  /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
  /(?:^|[^A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/,
  /(?:^|[^A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?:$|[^A-Za-z0-9])/,
  /(?:^|[^A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}/,
  /(?:^|[^A-Za-z0-9])hf_[A-Za-z0-9]{20,}/,
  /(?:^|[^A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(?:^|[^A-Za-z0-9])eyJ[A-Za-z0-9_-]{20,}/,
  /(?:^|[^A-Za-z0-9])(?:basic|bearer)[:_][A-Za-z0-9._:/@+-]{6,}/i,
  /(?:^|[^A-Za-z0-9])(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|private[-_]?key|client[-_]?secret|password|secret|token|authorization):/i,
];

function boundedString(value: string | undefined): string | undefined {
  return boundedSSEMetadataValue(value);
}

function hasAwsSecretAccessKeyShape(value: string): boolean {
  let start = 0;
  for (;;) {
    const candidate = value.slice(start);
    const colonIndex = candidate.indexOf(':');
    const withoutVariant = colonIndex === -1 ? candidate : candidate.slice(0, colonIndex);
    if (
      AWS_SECRET_ACCESS_KEY_PATTERN.test(candidate) ||
      AWS_SECRET_ACCESS_KEY_PATTERN.test(withoutVariant)
    ) {
      return true;
    }
    const nextSlash = value.indexOf('/', start);
    if (nextSlash === -1) return false;
    start = nextSlash + 1;
  }
}

/**
 * Retain only bounded, identifier-shaped, non-sensitive requested model names.
 * Rejects whitespace, URLs, path traversal, oversized values, credential-like tokens,
 * and anything altered by PII redaction so untrusted request fields never leak into
 * queue metadata or analytics.
 */
export function sanitizeRequestedModel(value: string | undefined): string | undefined {
  const bounded = boundedString(value);
  if (!bounded || bounded.length > MAX_REQUESTED_MODEL_LENGTH) return undefined;
  if (!REQUESTED_MODEL_PATTERN.test(bounded)) return undefined;
  if (
    bounded.includes('://') ||
    bounded.includes('..') ||
    bounded.includes('::') ||
    URL_USERINFO_PATTERN.test(bounded)
  ) {
    return undefined;
  }
  if (
    hasAwsSecretAccessKeyShape(bounded) ||
    SECRET_LIKE_MODEL_PATTERNS.some((pattern) => pattern.test(bounded))
  ) {
    return undefined;
  }
  if (redactText(bounded) !== bounded) return undefined;
  return bounded;
}

/** Keep only bounded response metadata; body text remains encrypted. */
export function sanitizeResponseMetadata(
  metadata: Partial<LLMResponseMetadata> | LLMResponseMetadataSummary,
): LLMResponseMetadataSummary {
  const safe: LLMResponseMetadataSummary = {};
  const id = boundedString(metadata.id);
  const model = boundedString(metadata.model);
  const object = boundedString(metadata.object);
  const finishReason = boundedString(metadata.finishReason);
  const nativeFinishReason = boundedString(metadata.nativeFinishReason);
  const stopReason = boundedString(metadata.stopReason ?? undefined);
  const stopSequence = boundedString(metadata.stopSequence ?? undefined);

  if (id) safe.id = id;
  if (model) safe.model = model;
  if (object) safe.object = object;
  if (typeof metadata.created === 'number' && Number.isFinite(metadata.created)) {
    safe.created = metadata.created;
  }
  if (finishReason) safe.finishReason = finishReason;
  if (nativeFinishReason) safe.nativeFinishReason = nativeFinishReason;
  if (stopReason) safe.stopReason = stopReason;
  if (stopSequence) safe.stopSequence = stopSequence;
  if (typeof metadata.hasLogprobs === 'boolean') safe.hasLogprobs = metadata.hasLogprobs;
  if (typeof metadata.reasoningTokens === 'number' && Number.isFinite(metadata.reasoningTokens)) {
    safe.reasoningTokens = metadata.reasoningTokens;
  }

  const summary = metadata as LLMResponseMetadataSummary;
  const legacy = metadata as Partial<LLMResponseMetadata>;
  if (typeof summary.hasRefusal === 'boolean') {
    safe.hasRefusal = summary.hasRefusal;
  } else if (legacy.refusal !== undefined) {
    safe.hasRefusal = legacy.refusal !== null;
  }
  if (typeof summary.hasReasoning === 'boolean') {
    safe.hasReasoning = summary.hasReasoning;
  } else if (legacy.reasoning !== undefined) {
    safe.hasReasoning = legacy.reasoning !== null;
  }

  return safe;
}

function sanitizeContentBlock(block: AnthropicContentBlock): AnthropicContentBlock | undefined {
  if (block.type !== 'text' && block.type !== 'tool_use' && block.type !== 'thinking') {
    return undefined;
  }

  const safe: AnthropicContentBlock = {
    index: block.index,
    type: block.type,
    startTimestamp: block.startTimestamp,
  };
  const toolUseId = boundedString(block.toolUseId);
  const toolName = boundedString(block.toolName);
  if (toolUseId) safe.toolUseId = toolUseId;
  if (toolName) safe.toolName = toolName;
  if (block.stopTimestamp !== undefined) safe.stopTimestamp = block.stopTimestamp;
  if (block.thinkingTextLength !== undefined) {
    safe.thinkingTextLength = block.thinkingTextLength;
  }
  return safe;
}

type SSEUsage = NonNullable<SSEMessage['usage']>;
const SSE_USAGE_KEYS: (keyof SSEUsage)[] = [
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'cache_write_tokens',
  'cached_tokens',
  'ephemeral_5m_input_tokens',
  'ephemeral_1h_input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'cost',
  'prompt_token_count',
  'candidates_token_count',
  'cached_content_token_count',
  'total_token_count',
  'thoughts_token_count',
];

function sanitizeSSEUsage(usage: SSEUsage): SSEUsage {
  const safe: SSEUsage = {};
  for (const key of SSE_USAGE_KEYS) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value)) safe[key] = value;
  }
  return safe;
}

function sanitizeSSEMessage(message: SSEMessage): SSEMessage {
  const safe: SSEMessage = {
    messageStart: message.messageStart,
    events: message.events.slice(0, MAX_SSE_EVENTS_PER_MESSAGE).flatMap((event) => {
      const type = boundedString(event.type);
      return type ? [{ type, timestamp: event.timestamp }] : [];
    }),
  };
  if (message.messageStop !== undefined) safe.messageStop = message.messageStop;
  if (message.usage) safe.usage = sanitizeSSEUsage(message.usage);
  if (message.metadata) safe.metadata = sanitizeResponseMetadata(message.metadata);
  if (message.contentBlocks) {
    safe.contentBlocks = message.contentBlocks
      .slice(0, MAX_SSE_CONTENT_BLOCKS_PER_MESSAGE)
      .flatMap((block) => {
        const safeBlock = sanitizeContentBlock(block);
        return safeBlock ? [safeBlock] : [];
      });
  }
  return safe;
}

export function sanitizeSSEStreamData(streamData: SSEStreamData): SSEStreamData {
  return {
    messages: streamData.messages.slice(0, MAX_SSE_MESSAGES).map(sanitizeSSEMessage),
  };
}
