const COLUMN_CATEGORIES = new Set(['standard', 'ai', 'http']);

export interface TraceColumnMeta {
  category: 'standard' | 'ai' | 'http';
  label: string;
}

export function readTraceColumnMeta(meta: unknown): TraceColumnMeta | undefined {
  if (meta === undefined) return undefined;
  if (typeof meta !== 'object' || meta === null) {
    throw new TypeError('Column metadata must be an object');
  }

  const { category, label } = meta as Record<string, unknown>;
  if (
    typeof category !== 'string' ||
    !COLUMN_CATEGORIES.has(category) ||
    typeof label !== 'string'
  ) {
    throw new TypeError('Column metadata must include a valid category and label');
  }

  return { category: category as TraceColumnMeta['category'], label };
}
