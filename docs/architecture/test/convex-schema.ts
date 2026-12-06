import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot } from './source-scan';

interface Schema {
  tables: Record<string, { validator: { json: unknown } }>;
}

async function loadSchema(): Promise<Schema> {
  // A computed specifier keeps the Convex workspace out of the architecture package's tsc run.
  const schemaUrl = pathToFileURL(join(repoRoot, 'packages/convex/schema.ts')).href;
  return (await import(schemaUrl)).default as Schema;
}

export async function convexTables(): Promise<string[]> {
  return Object.keys((await loadSchema()).tables);
}

function referencedTables(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  if ('type' in value && value.type === 'id' && 'tableName' in value) {
    return [String(value.tableName)];
  }
  return Object.values(value).flatMap(referencedTables);
}

export async function crossGroupReferences(groups: Map<string, string>): Promise<Set<string>> {
  const references = new Set<string>();
  for (const [table, definition] of Object.entries((await loadSchema()).tables)) {
    const owner = groups.get(table);
    for (const target of referencedTables(definition.validator.json)) {
      const other = groups.get(target);
      // Convex system IDs (such as _scheduled_functions) have no application table.
      if (owner && other && owner !== other) references.add(`${owner} -> ${other}`);
    }
  }
  return references;
}
