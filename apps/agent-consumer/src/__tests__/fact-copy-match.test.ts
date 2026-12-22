import { describe, expect, it } from 'vitest';
import { factCopyMismatch } from '../fact-copy-match';

const message = {
  source: 'claude',
  UserId: 'user',
  role: 'assistant',
  model: 'claude-opus-5-6',
  vendor_message_id: 'msg_1',
  EventAt: '2026-12-16 10:00:00.000',
  turn_index: 4,
  input_tokens: 10,
  output_tokens: 20,
  cache_read_tokens: 30,
  cache_creation_tokens: 40,
  reasoning_tokens: 0,
};
const tool = {
  source: 'claude',
  UserId: 'user',
  tool_use_id: 'toolu_1',
  tool_name: 'Bash',
  status: 'success',
};
const file = {
  source: 'claude',
  UserId: 'user',
  vendor_message_id: 'msg_1',
  source_block_index: 1,
  normalized_repo_path: 'src/a.ts',
  operation: 'edit',
  EventAt: '2026-12-16 10:00:00.000',
};

describe('factCopyMismatch', () => {
  it('matches a response by its provider id even when its position moved', () => {
    const copy = { ...message, turn_index: 9, EventAt: '2026-12-16 10:00:01.000' };
    expect(factCopyMismatch('messages', copy, message)).toBeNull();
  });

  it.each([
    ['vendor_message_id', 'msg_2'],
    ['UserId', 'someone-else'],
    ['model', 'claude-haiku-5-5'],
    ['role', 'user'],
    ['source', 'codex'],
  ])('refuses a response whose %s differs', (field, value) => {
    expect(factCopyMismatch('messages', message, { ...message, [field]: value })).toBe(
      `${field} differs from the original`,
    );
  });

  it('never keeps the less complete response', () => {
    const partial = { ...message, output_tokens: 2 };
    expect(factCopyMismatch('messages', partial, message)).toBeNull();
    expect(factCopyMismatch('messages', message, partial)).toBe(
      'the original has fewer tokens than the copy',
    );
  });

  it('refuses a response without a provider id', () => {
    const anonymous = { ...message, vendor_message_id: '' };
    expect(factCopyMismatch('messages', anonymous, anonymous)).toBe('vendor_message_id is missing');
  });

  it('matches a prompt on time and position because a fork gives it a new id', () => {
    const prompt = { ...message, role: 'user', vendor_message_id: 'uuid-1' };
    const copy = { ...prompt, vendor_message_id: 'uuid-2' };
    expect(factCopyMismatch('messages', copy, prompt)).toBeNull();
    expect(factCopyMismatch('messages', { ...copy, turn_index: 5 }, prompt)).toBe(
      'turn_index differs from the original',
    );
    expect(
      factCopyMismatch('messages', { ...copy, EventAt: '2026-12-16 10:00:00.001' }, prompt),
    ).toBe('EventAt differs from the original');
  });

  it('refuses every other source, whose ids can repeat between sessions', () => {
    const codex = { ...message, source: 'codex' };
    expect(factCopyMismatch('messages', codex, codex)).toBe(
      'only Claude facts can be removed as copies',
    );
  });

  it('matches a tool call by id and keeps the one with a known outcome', () => {
    expect(factCopyMismatch('tool_events', { ...tool, status: 'unknown' }, tool)).toBeNull();
    expect(factCopyMismatch('tool_events', tool, { ...tool, status: 'unknown' })).toBe(
      'the original does not have the outcome of the copy',
    );
    expect(factCopyMismatch('tool_events', tool, { ...tool, tool_use_id: 'toolu_2' })).toBe(
      'tool_use_id differs from the original',
    );
  });

  it('matches a file touch on its message, block, path, operation and time', () => {
    expect(factCopyMismatch('file_events', { ...file }, file)).toBeNull();
    for (const field of ['source_block_index', 'normalized_repo_path', 'operation', 'EventAt'])
      expect(factCopyMismatch('file_events', { ...file, [field]: 'other' }, file)).toBe(
        `${field} differs from the original`,
      );
  });

  it('refuses rows that lack a compared field', () => {
    const { model: _model, ...incomplete } = message;
    expect(factCopyMismatch('messages', incomplete, incomplete)).toBe('model is missing');
  });
});
