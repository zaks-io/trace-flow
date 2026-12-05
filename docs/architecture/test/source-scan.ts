import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Reads the repository's apps and packages for the coverage rules. Paths are repository-relative.

export const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

const createTable =
  /\bcreate\s+(?:temp(?:orary)?\s+|virtual\s+)?table\s+(?:if\s+not\s+exists\s+)?(?!if\s+not\s+exists\b)(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|(\w+))/gi;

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

const quoteClosers: Record<string, string> = { "'": "'", '"': '"', '`': '`', '[': ']' };

// Drops SQL comments but keeps quoted strings and identifiers whole, so a commented-out statement
// creates no table and a comment inside a statement hides none.
function withoutSqlComments(sql: string): string {
  let kept = '';
  let i = 0;
  while (i < sql.length) {
    const closer = quoteClosers[sql[i]!];
    if (closer) {
      const end = sql.indexOf(closer, i + 1);
      const next = end === -1 ? sql.length : end + 1;
      kept += sql.slice(i, next);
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
 * their escapes decoded and SQL comments removed, so neither comments nor escape sequences can hide
 * or invent a table.
 */
export function createdTables(code: string, fileName = 'source.ts'): string[] {
  const tables: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      for (const match of withoutSqlComments(node.text).matchAll(createTable)) {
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
    const code = readFileSync(file, 'utf8');
    tables = /create/i.test(code) ? createdTables(code, path) : [];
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

/** The names a file exports from its own class, function and variable declarations. */
export function exportedValues(path: string): Set<string> {
  const source = parseSource(readFileSync(join(repoRoot, path), 'utf8'), path);
  const names = new Set<string>();
  for (const statement of source.statements) {
    const exported = ts.canHaveModifiers(statement)
      ? ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : false;
    if (!exported) continue;
    if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
      if (statement.name) names.add(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name)) names.add(name.text);
      }
    }
  }
  return names;
}

/**
 * For each source, the repository files that declare the values it imports. TypeScript resolves
 * them as the build does, through package exports, subpaths and re-exports, so a renamed or
 * re-exported schema helper is still found. Type-only imports load no code and are skipped; a
 * namespace or side-effect import counts every value the module exports.
 */
export function importedDeclarations(paths: string[]): Map<string, string[]> {
  const config = ts.getParsedCommandLineOfConfigFile(join(repoRoot, 'tsconfig.json'), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (!config) throw new Error('The repository tsconfig.json could not be read');
  const program = ts.createProgram(
    paths.map((path) => join(repoRoot, path)),
    { ...config.options, noEmit: true, types: [] },
  );
  const checker = program.getTypeChecker();

  const declaringFiles = (symbol: ts.Symbol | undefined): string[] => {
    const target =
      symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return (target?.declarations ?? []).map((declaration) => declaration.getSourceFile().fileName);
  };
  const moduleFiles = (specifier: ts.Expression): string[] => {
    const module = checker.getSymbolAtLocation(specifier);
    if (!module) return [];
    return [
      ...declaringFiles(module),
      ...checker.getExportsOfModule(module).flatMap(declaringFiles),
    ];
  };

  return new Map(
    paths.map((path) => {
      const source = program.getSourceFile(join(repoRoot, path));
      if (!source) throw new Error(`TypeScript could not load ${path}`);
      const files = source.statements.filter(ts.isImportDeclaration).flatMap((statement) => {
        const clause = statement.importClause;
        if (clause?.isTypeOnly) return [];
        const bindings = clause?.namedBindings;
        if (!clause || (bindings && ts.isNamespaceImport(bindings))) {
          return moduleFiles(statement.moduleSpecifier);
        }
        return [
          ...(clause.name ? declaringFiles(checker.getSymbolAtLocation(clause.name)) : []),
          ...(bindings && ts.isNamedImports(bindings)
            ? bindings.elements
                .filter((element) => !element.isTypeOnly)
                .flatMap((element) => declaringFiles(checker.getSymbolAtLocation(element.name)))
            : []),
        ];
      });
      const inRepository = files
        .map((file) => relative(repoRoot, file))
        .filter((file) => !file.startsWith('..') && !file.includes('node_modules'));
      return [path, [...new Set(inRepository)]];
    }),
  );
}
