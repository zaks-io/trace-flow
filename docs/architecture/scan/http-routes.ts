import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { appRouterRoutes, hasExport } from './app-router-routes';
import { honoRoutes, mergePath, type ImportedPath } from './hono-routes';
import { isSource, repoRoot, workspaceDirectories } from './source-scan';

// Reads the HTTP routes each app and the Convex backend declare, for the route coverage rule.

export interface DeclaredRoute {
  method: string;
  path: string;
}

const skippedDirectories = new Set([
  'node_modules',
  '_generated',
  'dist',
  '.next',
  '.open-next',
  '.wrangler',
]);
function sourceFilesUnder(dir: string): string[] {
  const root = join(repoRoot, dir);
  const walk = (path: string): string[] =>
    readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory()) return skippedDirectories.has(entry.name) ? [] : walk(child);
      return [relative(root, child).split(sep).join('/')];
    });
  return existsSync(root) ? walk(root) : [];
}

function workspaceEntry(specifier: string): string | undefined {
  const [, name, subpath] = /^(@[^/]+\/[^/]+|[^/]+)(\/.+)?$/.exec(specifier) ?? [];
  for (const dir of workspaceDirectories()) {
    const manifest = join(repoRoot, dir, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
      name?: string;
      exports?: Record<string, unknown>;
    };
    const target = pkg.name === name ? pkg.exports?.[`.${subpath ?? ''}`] : undefined;
    if (typeof target === 'string') return resolve(repoRoot, dir, target);
  }
  return undefined;
}

function moduleFile(fromFile: string, specifier: string): string {
  const base = specifier.startsWith('.') ? resolve(dirname(fromFile), specifier) : undefined;
  const file = base
    ? [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(
        (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
      )
    : workspaceEntry(specifier);
  if (!file) throw new Error(`${fromFile}: cannot resolve ${specifier}`);
  return file;
}

interface Binding {
  file: string;
  name: string;
}

// Where an export is declared and under which name, following re-exports and renames, so only
// that module is imported. Modules are resolved only for re-exports that could hold the name.
function declaration(file: string, name: string): Binding | undefined {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const from = (statement: ts.ExportDeclaration) =>
    statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      ? moduleFile(file, statement.moduleSpecifier.text)
      : undefined;
  for (const statement of source.statements) {
    if (
      ts.isVariableStatement(statement) &&
      hasExport(statement) &&
      statement.declarationList.declarations.some(
        (item) => ts.isIdentifier(item.name) && item.name.text === name,
      )
    ) {
      return { file, name };
    }
    if (!ts.isExportDeclaration(statement) || !statement.exportClause) continue;
    if (!ts.isNamedExports(statement.exportClause)) continue;
    const element = statement.exportClause.elements.find((item) => item.name.text === name);
    if (!element) continue;
    const original = (element.propertyName ?? element.name).text;
    const module = from(statement);
    // A local export { a as b } is read from this module under its exported name.
    return module ? declaration(module, original) : { file, name };
  }
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.exportClause) continue;
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    // A third-party export * cannot hold a workspace constant.
    if (!specifier.startsWith('.') && !workspaceEntry(specifier)) continue;
    const module = from(statement);
    const found = module && declaration(module, name);
    if (found) return found;
  }
  return undefined;
}

export async function importedValue(fromFile: string, { name, from, base }: ImportedPath) {
  const binding = declaration(moduleFile(fromFile, from), name);
  const value: unknown = binding && (await import(pathToFileURL(binding.file).href))[binding.name];
  if (typeof value !== 'string')
    throw new Error(`${fromFile}: ${name} from ${from} is not a string`);
  return mergePath(base, value);
}

/** Every route a workspace directory declares through Hono or the Next.js App Router. */
export async function declaredRoutes(dir: string): Promise<DeclaredRoute[]> {
  const all = sourceFilesUnder(dir);
  const files = all.filter(isSource);
  const absolute = (file: string) => join(repoRoot, dir, file);
  const read = (file: string) => readFileSync(absolute(file), 'utf8');
  const hono = await Promise.all(
    files
      .filter((file) => read(file).includes('Hono'))
      .flatMap((file) =>
        honoRoutes(read(file), `${dir}/${file}`).map(async ({ method, path }) => ({
          method,
          path: typeof path === 'string' ? path : await importedValue(absolute(file), path),
        })),
      ),
  );
  const appDir = 'src/app/';
  const next = all
    .filter((file) => file.startsWith(appDir) && !/(__tests__|\.test\.tsx?$)/.test(file))
    .flatMap((file) => appRouterRoutes(file.slice(appDir.length), () => read(file)));
  // A page and its parallel-route slots render one URL together, so each URL counts once.
  const unique = [
    ...new Map(next.map((route) => [`${route.method} ${route.path}`, route])).values(),
  ];
  return [...hono, ...unique];
}
