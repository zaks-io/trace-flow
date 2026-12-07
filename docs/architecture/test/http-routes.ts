import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { isSource, repoRoot } from './source-scan';

// Reads the HTTP routes each app and the Convex backend declare, for the route coverage rule.
// A route's path is the literal it registers, or the constant's name when it registers one.

export interface DeclaredRoute {
  method: string;
  path: string;
}

const honoMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
const httpMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const skippedDirectories = new Set([
  'node_modules',
  '_generated',
  'dist',
  '.next',
  '.open-next',
  '.wrangler',
]);

const isHonoConstructor = (node: ts.Expression | undefined): boolean =>
  !!node &&
  ts.isNewExpression(node) &&
  ts.isIdentifier(node.expression) &&
  ['Hono', 'OpenAPIHono'].includes(node.expression.text);

const isHonoType = (type: ts.TypeNode | undefined): boolean =>
  !!type &&
  ts.isTypeReferenceNode(type) &&
  ts.isIdentifier(type.typeName) &&
  ['Hono', 'OpenAPIHono', 'HonoWithConvex'].includes(type.typeName.text);

/** Routes registered on a Hono app the file creates or receives as a parameter. */
export function honoRoutes(code: string, fileName = 'source.ts'): DeclaredRoute[] {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest);
  const apps = new Set<string>();
  const findApps = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      ts.isIdentifier(node.name) &&
      (isHonoConstructor(node.initializer) || isHonoType(node.type))
    ) {
      apps.add(node.name.text);
    }
    ts.forEachChild(node, findApps);
  };
  findApps(source);

  const routes: DeclaredRoute[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      apps.has(node.expression.expression.text)
    ) {
      const call = node.expression.name.text;
      const [target] = node.arguments;
      // OpenAPIHono.doc serves the generated document on GET.
      const method = call === 'doc' ? 'GET' : honoMethods.has(call) ? call.toUpperCase() : null;
      if (method && target && (ts.isStringLiteralLike(target) || ts.isIdentifier(target))) {
        routes.push({ method, path: target.text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return routes;
}

const hasExport = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) &&
  !!ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

/** HTTP methods a Next.js route handler exports, by declaration or re-export. */
export function routeHandlerMethods(code: string, fileName = 'route.ts'): string[] {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest);
  const names = source.statements.flatMap((statement): string[] => {
    if (ts.isFunctionDeclaration(statement) && hasExport(statement) && statement.name) {
      return [statement.name.text];
    }
    if (ts.isVariableStatement(statement) && hasExport(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : [],
      );
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      return statement.exportClause.elements.map((element) => element.name.text);
    }
    return [];
  });
  return names.filter((name) => httpMethods.has(name));
}

/** The URL path of a Next.js App Router file, without route groups. */
export function appRouterPath(file: string): string {
  const segments = file
    .split('/')
    .slice(0, -1)
    .filter((segment) => !/^\(.+\)$/.test(segment));
  return `/${segments.join('/')}`;
}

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

/** Every route a workspace directory declares through Hono or the Next.js App Router. */
export function declaredRoutes(dir: string): DeclaredRoute[] {
  const files = sourceFilesUnder(dir).filter(isSource);
  const read = (file: string) => readFileSync(join(repoRoot, dir, file), 'utf8');
  const hono = files.flatMap((file) => honoRoutes(read(file), file));
  const appDir = 'src/app/';
  const next = files
    .filter((file) => file.startsWith(appDir))
    .flatMap((file) => {
      const name = file.slice(appDir.length);
      if (/(^|\/)page\.tsx?$/.test(name)) return [{ method: 'GET', path: appRouterPath(name) }];
      if (/(^|\/)route\.tsx?$/.test(name)) {
        return routeHandlerMethods(read(file), file).map((method) => ({
          method,
          path: appRouterPath(name),
        }));
      }
      return [];
    });
  return [...hono, ...next];
}
