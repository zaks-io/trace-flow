import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Reads the repository's apps and packages for the coverage rules. Paths are repository-relative.

export const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

// A whole CREATE TABLE statement: it starts the literal or follows a semicolon, and its name is
// followed by a column list, AS or USING, so prose that mentions CREATE TABLE creates nothing.
const createTable =
  /(?:^|;)\s*create\s+(?:temp(?:orary)?\s+|virtual\s+)?table\s+(?:if\s+not\s+exists\s+)?(?!if\s+not\s+exists\b)(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|(\w+))\s*(?:\(|as\b|using\b)/gi;

export const isSource = (path: string) =>
  /\.tsx?$/.test(path) && !/(__tests__|\.test\.tsx?$)/.test(path);

export function workspaceDirectories(): string[] {
  return ['apps', 'packages'].flatMap((parent) =>
    readdirSync(join(repoRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`)
      .filter(
        (dir) =>
          existsSync(join(repoRoot, dir, 'package.json')) ||
          existsSync(join(repoRoot, dir, 'Cargo.toml')),
      ),
  );
}

function parseSource(code: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest);
}

const identifierClosers: Record<string, string> = { '"': '"', '`': '`', '[': ']' };

// Drops SQL comments and the contents of string values but keeps quoted identifiers whole, so
// neither a commented-out statement nor a value that holds SQL text creates a table, and a comment
// inside a statement hides none.
function sqlStructure(sql: string): string {
  let kept = '';
  let i = 0;
  while (i < sql.length) {
    const closer = sql[i] === "'" ? "'" : identifierClosers[sql[i]!];
    if (closer) {
      const end = sql.indexOf(closer, i + 1);
      const next = end === -1 ? sql.length : end + 1;
      kept += closer === "'" ? "''" : sql.slice(i, next);
      i = next;
    } else if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      kept += ' ';
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      kept += ' ';
    } else {
      kept += sql[i];
      i++;
    }
  }
  return kept;
}

/**
 * The tables that SQL in the code's string and template literals creates. Literals are read with
 * their escapes decoded and SQL comments and string values removed, so none of them can hide or
 * invent a table.
 */
export function createdTables(code: string, fileName = 'source.ts'): string[] {
  const tables: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      for (const match of sqlStructure(node.text).matchAll(createTable)) {
        tables.push(match.slice(1).find((name) => name !== undefined)!);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(code, fileName));
  return tables;
}

const tablesByPath = new Map<string, string[]>();
export function sqliteTablesIn(path: string): string[] {
  const file = join(repoRoot, path);
  if (!existsSync(file)) return [];
  let tables = tablesByPath.get(path);
  if (!tables) {
    tables = createdTables(readFileSync(file, 'utf8'), path);
    tablesByPath.set(path, tables);
  }
  return tables;
}

/** Source files under each app's and package's `src/`, where Durable Objects and their schemas live. */
function sourceFiles(): string[] {
  return workspaceDirectories()
    .map((dir) => `${dir}/src`)
    .filter((src) => existsSync(join(repoRoot, src)))
    .flatMap((src) =>
      readdirSync(join(repoRoot, src), { recursive: true, encoding: 'utf8' })
        .filter(isSource)
        .map((file) => `${src}/${file}`),
    );
}

export function filesCreatingTables(): string[] {
  return sourceFiles().filter((path) => sqliteTablesIn(path).length > 0);
}
