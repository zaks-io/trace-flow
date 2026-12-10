import { createParser } from 'eventsource-parser';

export type BodyFormat = 'json' | 'sse' | 'text';

export interface ParsedSSEEvent {
  event: string | null;
  data: string;
  id?: string;
}

export interface FormattedBody {
  format: BodyFormat;
  content: string | object | ParsedSSEEvent[];
  raw: string;
}

export interface MergedSSEResponse {
  id: string | null;
  object: string | null;
  created: number | null;
  model: string | null;
  choices: {
    index: number;
    message: {
      role: string;
      content: string;
      tool_calls?: {
        id: string;
        type: string;
        function: {
          name: string;
          arguments: string;
        };
      }[];
    };
    finish_reason: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

function detectBodyFormat(body: string): BodyFormat {
  const trimmed = body?.trim();

  if (!trimmed?.length) {
    return 'text';
  }

  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Not valid JSON, continue checking
    }
  }

  if (trimmed.includes('event:') || trimmed.includes('data:')) {
    return 'sse';
  }

  return 'text';
}

function parseSSE(body: string): ParsedSSEEvent[] {
  const events: ParsedSSEEvent[] = [];
  const parser = createParser({
    onEvent(event) {
      events.push({
        event: event.event ?? null,
        data: event.data,
        id: event.id,
      });
    },
  });
  parser.feed(body);
  return events;
}

export function formatBodyForDisplay(body: string | null): FormattedBody | null {
  if (body === null || body === undefined) {
    return null;
  }

  const format = detectBodyFormat(body);

  switch (format) {
    case 'json':
      try {
        const parsed = JSON.parse(body) as object;
        return {
          format: 'json',
          content: parsed,
          raw: body,
        };
      } catch {
        return {
          format: 'text',
          content: body,
          raw: body,
        };
      }

    case 'sse':
      try {
        const events = parseSSE(body);
        return {
          format: 'sse',
          content: events,
          raw: body,
        };
      } catch {
        return {
          format: 'text',
          content: body,
          raw: body,
        };
      }

    case 'text':
    default:
      return {
        format: 'text',
        content: body,
        raw: body,
      };
  }
}

export function mergeSSEEvents(events: ParsedSSEEvent[]): MergedSSEResponse {
  const result: MergedSSEResponse = {
    id: null,
    object: 'chat.completion',
    created: null,
    model: null,
    choices: [],
  };

  const choicesMap = new Map<
    number,
    {
      index: number;
      role: string;
      content: string;
      tool_calls: Map<
        number,
        {
          id: string;
          type: string;
          function: { name: string; arguments: string };
        }
      >;
      finish_reason: string | null;
    }
  >();

  const ensureChoice = (index: number, defaultRole = 'assistant') => {
    let existing = choicesMap.get(index);
    if (!existing) {
      existing = {
        index,
        role: defaultRole,
        content: '',
        tool_calls: new Map(),
        finish_reason: null,
      };
      choicesMap.set(index, existing);
    }
    return existing;
  };

  for (const event of events) {
    if (event.event === 'done' || event.data === '[DONE]') {
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const eventType = (typeof parsed.type === 'string' ? parsed.type : null) ?? event.event;
    const responseObj =
      parsed.response && typeof parsed.response === 'object'
        ? (parsed.response as Record<string, unknown>)
        : undefined;

    // Extract metadata from top-level (OpenAI Chat), message object (Anthropic), or response object
    // (OpenAI / Meta Responses API).
    const message =
      parsed.message && typeof parsed.message === 'object'
        ? (parsed.message as Record<string, unknown>)
        : undefined;
    if (parsed.id && !result.id) {
      result.id = parsed.id as string;
    } else if (message?.id && !result.id) {
      result.id = message.id as string;
    } else if (typeof responseObj?.id === 'string' && !result.id) {
      result.id = responseObj.id;
    }
    if (parsed.created && !result.created) {
      result.created = parsed.created as number;
    } else if (typeof responseObj?.created_at === 'number' && !result.created) {
      result.created = responseObj.created_at;
    }
    if (parsed.model && !result.model) {
      result.model = parsed.model as string;
    } else if (message?.model && !result.model) {
      result.model = message.model as string;
    } else if (typeof responseObj?.model === 'string' && !result.model) {
      result.model = responseObj.model;
    }

    // Merge usage from any event that has it
    if (parsed.usage) {
      result.usage = { ...result.usage, ...(parsed.usage as MergedSSEResponse['usage']) };
    }
    if (message?.usage) {
      result.usage = { ...result.usage, ...(message.usage as MergedSSEResponse['usage']) };
    }
    if (responseObj?.usage && typeof responseObj.usage === 'object') {
      result.usage = { ...result.usage, ...(responseObj.usage as MergedSSEResponse['usage']) };
    }

    // Handle OpenAI / Meta Responses API SSE events (`response.*`).
    if (eventType === 'response.output_text.delta' && typeof parsed.delta === 'string') {
      ensureChoice(0).content += parsed.delta;
      continue;
    }
    if (eventType === 'response.output_item.added') {
      const item =
        parsed.item && typeof parsed.item === 'object'
          ? (parsed.item as Record<string, unknown>)
          : undefined;
      if (item?.type === 'function_call') {
        const choice = ensureChoice(0);
        const toolIndex =
          typeof parsed.output_index === 'number' ? parsed.output_index : choice.tool_calls.size;
        choice.tool_calls.set(toolIndex, {
          id:
            typeof item.call_id === 'string'
              ? item.call_id
              : typeof item.id === 'string'
                ? item.id
                : '',
          type: 'function',
          function: {
            name: typeof item.name === 'string' ? item.name : '',
            arguments: typeof item.arguments === 'string' ? item.arguments : '',
          },
        });
      }
      continue;
    }
    if (
      eventType === 'response.function_call_arguments.delta' &&
      typeof parsed.delta === 'string'
    ) {
      const choice = ensureChoice(0);
      const toolIndex = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
      if (!choice.tool_calls.has(toolIndex)) {
        choice.tool_calls.set(toolIndex, {
          id: '',
          type: 'function',
          function: { name: '', arguments: '' },
        });
      }
      choice.tool_calls.get(toolIndex)!.function.arguments += parsed.delta;
      continue;
    }
    if (
      (eventType === 'response.completed' ||
        eventType === 'response.incomplete' ||
        eventType === 'response.failed') &&
      responseObj
    ) {
      const choice = ensureChoice(0);
      if (typeof responseObj.status === 'string') {
        choice.finish_reason = responseObj.status;
      }
      if (Array.isArray(responseObj.output)) {
        const needsText = choice.content.length === 0;
        const needsTools = choice.tool_calls.size === 0;
        const fallbackTexts: string[] = [];
        let fallbackToolIndex = 0;
        for (const item of responseObj.output) {
          if (!item || typeof item !== 'object') continue;
          const typed = item as {
            type?: unknown;
            content?: unknown;
            call_id?: unknown;
            id?: unknown;
            name?: unknown;
            arguments?: unknown;
          };
          if (needsText && typed.type === 'message' && Array.isArray(typed.content)) {
            for (const part of typed.content) {
              if (
                part &&
                typeof part === 'object' &&
                typeof (part as { text?: unknown }).text === 'string'
              ) {
                fallbackTexts.push((part as { text: string }).text);
              }
            }
          } else if (needsTools && typed.type === 'function_call') {
            choice.tool_calls.set(fallbackToolIndex++, {
              id:
                typeof typed.call_id === 'string'
                  ? typed.call_id
                  : typeof typed.id === 'string'
                    ? typed.id
                    : '',
              type: 'function',
              function: {
                name: typeof typed.name === 'string' ? typed.name : '',
                arguments: typeof typed.arguments === 'string' ? typed.arguments : '',
              },
            });
          }
        }
        if (needsText && fallbackTexts.length > 0) {
          choice.content = fallbackTexts.join('\n');
        }
      }
      continue;
    }

    // Extract stop_reason from delta (Anthropic message_delta)
    const delta =
      parsed.delta && typeof parsed.delta === 'object'
        ? (parsed.delta as Record<string, unknown>)
        : undefined;
    if (delta?.stop_reason && choicesMap.size > 0) {
      const firstChoice = choicesMap.get(0);
      if (firstChoice) {
        firstChoice.finish_reason = delta.stop_reason as string;
      }
    }

    // Handle Anthropic content_block_delta: delta.text
    if (typeof delta?.text === 'string') {
      const index = (parsed.index as number) ?? 0;
      ensureChoice(index).content += delta.text;
    }

    // Handle OpenAI format: choices[].delta
    const choices = parsed.choices as
      | {
          index?: number;
          delta?: {
            role?: string;
            content?: string;
            tool_calls?: {
              index?: number;
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string };
            }[];
          };
          finish_reason?: string;
        }[]
      | undefined;

    if (choices) {
      for (const choice of choices) {
        const index = choice.index ?? 0;
        const choiceDelta = choice.delta;

        if (!choicesMap.has(index)) {
          choicesMap.set(index, {
            index,
            role: '',
            content: '',
            tool_calls: new Map(),
            finish_reason: null,
          });
        }

        const choiceData = choicesMap.get(index)!;

        if (choiceDelta?.role) {
          choiceData.role = choiceDelta.role;
        }
        if (choiceDelta?.content) {
          choiceData.content += choiceDelta.content;
        }
        if (choice.finish_reason) {
          choiceData.finish_reason = choice.finish_reason;
        }

        if (choiceDelta?.tool_calls) {
          for (const toolCall of choiceDelta.tool_calls) {
            const toolIndex = toolCall.index ?? 0;
            if (!choiceData.tool_calls.has(toolIndex)) {
              choiceData.tool_calls.set(toolIndex, {
                id: '',
                type: 'function',
                function: { name: '', arguments: '' },
              });
            }
            const existingTool = choiceData.tool_calls.get(toolIndex)!;
            if (toolCall.id) existingTool.id = toolCall.id;
            if (toolCall.type) existingTool.type = toolCall.type;
            if (toolCall.function?.name) existingTool.function.name += toolCall.function.name;
            if (toolCall.function?.arguments)
              existingTool.function.arguments += toolCall.function.arguments;
          }
        }
      }
    }
  }

  result.choices = Array.from(choicesMap.values())
    .sort((a, b) => a.index - b.index)
    .map((choice) => ({
      index: choice.index,
      message: {
        role: choice.role || 'assistant',
        content: choice.content,
        ...(choice.tool_calls.size > 0 && {
          // Sort by the streaming tool-call index (the map key), not the opaque string id
          // (e.g. `call_AbC123`) which parseInt turns into NaN, leaving deltas in arrival order.
          tool_calls: Array.from(choice.tool_calls.entries())
            .sort(([a], [b]) => a - b)
            .map(([, toolCall]) => toolCall),
        }),
      },
      finish_reason: choice.finish_reason,
    }));

  if (result.choices.length === 0) {
    result.choices.push({
      index: 0,
      message: { role: 'assistant', content: '' },
      finish_reason: null,
    });
  }

  return result;
}
