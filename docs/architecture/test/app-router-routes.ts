import ts from 'typescript';
import { joinPath } from './hono-routes';
import type { DeclaredRoute } from './http-routes';

// Reads the routes Next.js App Router files serve.

const httpMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export const hasExport = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) &&
  !!ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

/** HTTP methods a Next.js route handler exports, by declaration or re-export. */
export function routeHandlerMethods(code: string, fileName = 'route.ts'): string[] {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest);
  const names = source.statements.flatMap((statement): string[] => {
    // A default export serves no method, whatever its function is named.
    if (
      ts.isFunctionDeclaration(statement) &&
      hasExport(statement) &&
      !ts
        .getModifiers(statement)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) &&
      statement.name
    ) {
      return [statement.name.text];
    }
    if (ts.isVariableStatement(statement) && hasExport(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : [],
      );
    }
    if (ts.isExportDeclaration(statement) && !statement.exportClause && !statement.isTypeOnly) {
      throw new Error(`${fileName}: export * hides which HTTP methods the route handler serves`);
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      return statement.exportClause.elements
        .filter((element) => !element.isTypeOnly)
        .map((element) => element.name.text);
    }
    return [];
  });
  return names.filter((name) => httpMethods.has(name));
}

/** The URL path of a Next.js App Router file, without route groups or parallel-route slots. */
export function appRouterPath(file: string): string {
  const segments = file.split('/').slice(0, -1);
  const intercepting = segments.find((segment) => /^\(\.{1,3}\)/.test(segment));
  if (intercepting)
    throw new Error(`${file}: intercepting route ${intercepting} has no URL of its own`);
  return `/${segments.filter((segment) => !/^\(.+\)$/.test(segment) && !segment.startsWith('@')).join('/')}`;
}

// Next.js metadata files the App Router serves as routes, and the URL each one takes.
const metadataRoutes: [RegExp, (match: RegExpExecArray) => string][] = [
  [/^sitemap\.(ts|tsx|xml)$/, () => 'sitemap.xml'],
  [/^robots\.(ts|tsx|txt)$/, () => 'robots.txt'],
  [/^manifest\.(ts|tsx|json|webmanifest)$/, () => 'manifest.webmanifest'],
  [
    /^(opengraph-image|twitter-image|icon|apple-icon)\.(png|jpe?g|gif|svg|ico|tsx?)$/,
    ([, name, ext]) => (/^tsx?$/.test(ext!) ? name! : `${name}.${ext}`),
  ],
];

/** The routes one App Router file serves. */
export function appRouterRoutes(file: string, code: () => string): DeclaredRoute[] {
  const name = file.split('/').at(-1)!;
  const directory = appRouterPath(file);
  if (/^page\.(tsx?|jsx?|mdx)$/.test(name)) return [{ method: 'GET', path: directory }];
  if (/^route\.(tsx?|jsx?)$/.test(name)) {
    return routeHandlerMethods(code(), file).map((method) => ({ method, path: directory }));
  }
  for (const [pattern, urlName] of metadataRoutes) {
    const match = pattern.exec(name);
    if (match) return [{ method: 'GET', path: joinPath(directory, urlName(match)) }];
  }
  return [];
}
