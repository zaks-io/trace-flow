import type { InputContentBlock, InputMessage, SSEStreamData } from '@trace-flow/types';
import { PROVIDER_SCHEMAS } from '../schemas';
import { anthropic } from './anthropic';
import {
  aggregateOpenAIStyleSSETokens,
  findOpenAIStyleStreamFailure,
  handleOpenAIStyleSSEEvent,
  parseOpenAIStyleRequestBody,
  parseOpenAIStyleResponseMetadata,
  parseOpenAIStyleResponseTokenUsage,
} from './openai-style';
import type { ParsedSSEEvent, Provider, ResponseMetadataContext } from './types';

const ANTHROPIC_SSE_EVENTS = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'ping',
]);

const ANTHROPIC_PATH_MARKER = /\/v1\/messages(?:\/|$|\?)/i;
const OPENAI_PATH_MARKER = /\/v1\/(?:responses|chat\/completions)(?:\/|$|\?)/i;

function isAnthropicMessageContext(body: string, ctx?: ResponseMetadataContext): boolean {
  if (ctx?.targetUrl) {
    if (ANTHROPIC_PATH_MARKER.test(ctx.targetUrl)) {
      return true;
    }
    if (OPENAI_PATH_MARKER.test(ctx.targetUrl)) {
      return false;
    }
  }
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    // OpenAI Responses API nests `{ type: 'message' }` inside `output[]`; only treat top-level
    // Anthropic message payloads as Anthropic so `/v1/responses` bodies never misroute.
    if (
      parsed.object === 'response' ||
      parsed.object === 'chat.completion' ||
      Array.isArray(parsed.output)
    ) {
      return false;
    }
    return parsed.type === 'message' || 'stop_reason' in parsed;
  } catch {
    return false;
  }
}

// OpenAI Chat Completions records synthetic `content_block_delta` events in sse-state, so detect
// Anthropic streams from framing events that OpenAI-style streams never emit.
const ANTHROPIC_STREAM_MARKERS = new Set([
  'message_start',
  'content_block_start',
  'content_block_stop',
  'message_delta',
  'message_stop',
]);

function isAnthropicStream(state: SSEStreamData): boolean {
  return state.messages.some((message) =>
    message.events.some((event) => ANTHROPIC_STREAM_MARKERS.has(event.type)),
  );
}

function normalizeMetaRole(role: string): InputMessage['role'] {
  if (role === 'developer' || role === 'system') return 'system';
  if (role === 'assistant') return 'assistant';
  if (role === 'tool') return 'tool';
  return 'user';
}

function parseResponsesRequestBody(parsed: {
  instructions?: unknown;
  input?: unknown;
}): InputMessage[] | null {
  const inputMessages: InputMessage[] = [];

  if (typeof parsed.instructions === 'string' && parsed.instructions.length > 0) {
    inputMessages.push({
      role: 'system',
      index: inputMessages.length,
      contentBlocks: [{ index: 0, type: 'text' }],
    });
  }

  if (typeof parsed.input === 'string') {
    inputMessages.push({
      role: 'user',
      index: inputMessages.length,
      contentBlocks: [{ index: 0, type: 'text' }],
    });
  } else if (Array.isArray(parsed.input)) {
    for (const item of parsed.input) {
      if (!item || typeof item !== 'object') continue;
      const typed = item as {
        type?: unknown;
        role?: unknown;
        content?: unknown;
        call_id?: unknown;
        name?: unknown;
      };
      if (typed.type === 'function_call_output') {
        inputMessages.push({
          role: 'tool',
          index: inputMessages.length,
          contentBlocks: [
            {
              index: 0,
              type: 'tool_result',
              toolResultId: typeof typed.call_id === 'string' ? typed.call_id : undefined,
            },
          ],
        });
      } else if (typed.type === 'function_call') {
        inputMessages.push({
          role: 'assistant',
          index: inputMessages.length,
          contentBlocks: [
            {
              index: 0,
              type: 'tool_call',
              toolUseId: typeof typed.call_id === 'string' ? typed.call_id : undefined,
              toolName: typeof typed.name === 'string' ? typed.name : undefined,
            },
          ],
        });
      } else if (typeof typed.role === 'string') {
        const contentBlocks: InputContentBlock[] = [];
        if (typeof typed.content === 'string') {
          contentBlocks.push({ index: 0, type: 'text' });
        } else if (Array.isArray(typed.content)) {
          for (const part of typed.content) {
            if (!part || typeof part !== 'object') continue;
            const partType = (part as { type?: unknown }).type;
            if (partType === 'input_image' || partType === 'image_url') {
              contentBlocks.push({ index: contentBlocks.length, type: 'image' });
            } else {
              contentBlocks.push({ index: contentBlocks.length, type: 'text' });
            }
          }
        }
        if (contentBlocks.length > 0) {
          inputMessages.push({
            role: normalizeMetaRole(typed.role),
            index: inputMessages.length,
            contentBlocks,
          });
        }
      }
    }
  }

  return inputMessages.length > 0 ? inputMessages : null;
}

function parseMetaRequestBody(body: string, ctx?: ResponseMetadataContext): InputMessage[] | null {
  if (ctx?.targetUrl && ANTHROPIC_PATH_MARKER.test(ctx.targetUrl)) {
    return anthropic.parseRequestBody(body);
  }
  try {
    const parsed = JSON.parse(body) as {
      system?: unknown;
      instructions?: unknown;
      input?: unknown;
      messages?: { role?: string; content?: unknown }[];
    };
    if (!parsed || typeof parsed !== 'object') return null;

    const isExplicitOpenAIPath = Boolean(ctx?.targetUrl && OPENAI_PATH_MARKER.test(ctx.targetUrl));
    // Anthropic Messages requests carry top-level `system` or Anthropic-specific content blocks
    // (`tool_use`, `tool_result`, `image`, `document` — OpenAI uses `image_url`/`input_image`).
    const hasAnthropicShape =
      !isExplicitOpenAIPath &&
      (parsed.system !== undefined ||
        (Array.isArray(parsed.messages) &&
          parsed.messages.some(
            (msg) =>
              Array.isArray(msg?.content) &&
              msg.content.some(
                (block) =>
                  block &&
                  typeof block === 'object' &&
                  ((block as { type?: unknown }).type === 'tool_use' ||
                    (block as { type?: unknown }).type === 'tool_result' ||
                    (block as { type?: unknown }).type === 'image' ||
                    (block as { type?: unknown }).type === 'document'),
              ),
          )));
    if (hasAnthropicShape) {
      return anthropic.parseRequestBody(body);
    }

    // OpenAI Responses API requests (`/meta/v1/responses`) carry `input` (and optional `instructions`).
    if (typeof parsed.input === 'string' || Array.isArray(parsed.input)) {
      return parseResponsesRequestBody(parsed);
    }

    // Meta Chat Completions supports `developer` as the high-precedence system role; normalize it
    // to `system` so InputMessage.role stays within the shared contract.
    if (Array.isArray(parsed.messages)) {
      const normalized = parsed.messages.map((msg) =>
        msg?.role === 'developer' ? { ...msg, role: 'system' } : msg,
      );
      return parseOpenAIStyleRequestBody(JSON.stringify({ ...parsed, messages: normalized }));
    }
    return parseOpenAIStyleRequestBody(body);
  } catch {
    return null;
  }
}

/**
 * Meta Model API serves three wire protocols on `https://api.meta.ai`:
 * OpenAI Responses (`/v1/responses`), OpenAI Chat Completions (`/v1/chat/completions`),
 * and Anthropic Messages (`/v1/messages`). Dispatching on endpoint/shape keeps token accounting
 * accurate for both `promptIncludesCache: true` (OpenAI) and `false` (Anthropic Messages).
 */
export const meta: Provider = {
  id: 'meta',
  baseUrl: 'https://api.meta.ai',
  tokenSchema: PROVIDER_SCHEMAS.meta,

  parseRequestBody: parseMetaRequestBody,
  parseResponseMetadata: (body, ctx) =>
    isAnthropicMessageContext(body, ctx)
      ? anthropic.parseResponseMetadata(body, ctx)
      : parseOpenAIStyleResponseMetadata(body),
  parseResponseTokenUsage: (body, ctx) =>
    isAnthropicMessageContext(body, ctx)
      ? anthropic.parseResponseTokenUsage(body, ctx)
      : parseOpenAIStyleResponseTokenUsage(body, 'meta'),

  handleSSEEvent: (event: ParsedSSEEvent, timestamp: number, state: SSEStreamData) => {
    if (
      (event.event && ANTHROPIC_SSE_EVENTS.has(event.event)) ||
      (event.event === 'error' && isAnthropicStream(state))
    ) {
      anthropic.handleSSEEvent(event, timestamp, state);
      return;
    }
    handleOpenAIStyleSSEEvent(event, timestamp, state);
  },
  aggregateSSETokens: (state) =>
    isAnthropicStream(state)
      ? anthropic.aggregateSSETokens(state)
      : aggregateOpenAIStyleSSETokens(state, 'meta'),
  findStreamFailure: (state) =>
    isAnthropicStream(state)
      ? anthropic.findStreamFailure(state)
      : findOpenAIStyleStreamFailure(state),
};
