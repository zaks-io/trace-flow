export type RemovableCategory = 'messages' | 'tool_events' | 'file_events';

type Row = Record<string, unknown>;

const TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'reasoning_tokens',
];

/**
 * Why `copy` is not provably the same event as `original`, or null when it is. Claude forks keep the
 * provider's message and tool ids, so those ids prove a copy. User prompts get a new id in the fork
 * and must match on time and position instead. Other sources reuse ids between sessions, so nothing
 * here can prove their copies.
 */
export function factCopyMismatch(
  category: RemovableCategory,
  copy: Row,
  original: Row,
): string | null {
  if (copy.source !== 'claude') return 'only Claude facts can be removed as copies';
  if (category === 'messages') {
    if (copy.role !== 'assistant')
      return differs(copy, original, [
        'source',
        'UserId',
        'role',
        'model',
        'EventAt',
        'turn_index',
        ...TOKEN_FIELDS,
      ]);
    return (
      missing(copy, 'vendor_message_id') ??
      differs(copy, original, ['source', 'UserId', 'role', 'model', 'vendor_message_id']) ??
      // A fork can copy a response before its final usage arrives. Never keep the smaller record.
      (TOKEN_FIELDS.every((field) => count(original, field) >= count(copy, field))
        ? null
        : 'the original has fewer tokens than the copy')
    );
  }
  if (category === 'tool_events')
    return (
      missing(copy, 'tool_use_id') ??
      differs(copy, original, ['source', 'UserId', 'tool_use_id', 'tool_name']) ??
      (copy.status === 'unknown' || copy.status === original.status
        ? null
        : 'the original does not have the outcome of the copy')
    );
  return (
    missing(copy, 'vendor_message_id') ??
    differs(copy, original, [
      'source',
      'UserId',
      'vendor_message_id',
      'source_block_index',
      'normalized_repo_path',
      'operation',
      'EventAt',
    ])
  );
}

function missing(row: Row, field: string): string | null {
  return typeof row[field] === 'string' && row[field].length > 0 ? null : `${field} is missing`;
}

function differs(copy: Row, original: Row, fields: string[]): string | null {
  for (const field of fields) {
    if (copy[field] === undefined || original[field] === undefined) return `${field} is missing`;
    if (copy[field] !== original[field]) return `${field} differs from the original`;
  }
  return null;
}

function count(row: Row, field: string): number {
  const value = Number(row[field]);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${field} in fact row`);
  return value;
}
