import ts from 'typescript';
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
      const { line } = source.getLineAndCharacterOfPosition(statement.getStart(source));
      throw new Error(
        `${fileName}:${line + 1}: export * hides which HTTP methods the route handler serves`,
      );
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

const isGroup = (segment: string) => /^\(.+\)$/.test(segment);
const isSlot = (segment: string) => segment.startsWith('@');

/** The URL path of a Next.js App Router file, without route groups or parallel-route slots. */
export function appRouterPath(file: string): string {
  const segments = file.split('/').slice(0, -1);
  const intercepting = segments.find((segment) => /^\(\.{1,3}\)/.test(segment));
  if (intercepting)
    throw new Error(`${file}: intercepting route ${intercepting} has no URL of its own`);
  return `/${segments.filter((segment) => !isGroup(segment) && !isSlot(segment)).join('/')}`;
}

// Next.js metadata file conventions, from next/dist/lib/metadata/is-metadata-route.js. Code files
// generate the response; the others are served as they are.
const codeExtension = /^(js|jsx|ts|tsx)$/;
const imageExtensions: Record<string, string[]> = {
  icon: ['ico', 'jpg', 'jpeg', 'png', 'svg'],
  'apple-icon': ['jpg', 'jpeg', 'png'],
  'opengraph-image': ['jpg', 'jpeg', 'png', 'gif'],
  'twitter-image': ['jpg', 'jpeg', 'png', 'gif'],
};

/** The file name a metadata file serves under, or undefined when the file is not one. */
function metadataName(name: string, atRoot: boolean): string | undefined {
  const [, base, ext] = /^(.+)\.([^.]+)$/.exec(name) ?? [];
  if (!base || !ext) return undefined;
  const code = codeExtension.test(ext);
  if (atRoot && name === 'favicon.ico') return name;
  if (atRoot && base === 'robots' && (code || ext === 'txt')) return 'robots.txt';
  if (atRoot && base === 'manifest' && (code || ['json', 'webmanifest'].includes(ext))) {
    return code ? 'manifest.webmanifest' : name;
  }
  if (base === 'sitemap' && (code || ext === 'xml')) return 'sitemap.xml';
  const image = /^(icon|apple-icon|opengraph-image|twitter-image)\d?$/.exec(base);
  if (image && (code || imageExtensions[image[1]!]!.includes(ext))) return code ? base : name;
  return undefined;
}

/** The routes one App Router file serves. */
export function appRouterRoutes(file: string, code: () => string): DeclaredRoute[] {
  const segments = file.split('/');
  const name = segments.at(-1)!;
  const directory = appRouterPath(file);
  if (/^page\.(tsx?|jsx?|mdx)$/.test(name)) return [{ method: 'GET', path: directory }];
  if (/^route\.(tsx?|jsx?)$/.test(name)) {
    return routeHandlerMethods(code(), file).map((method) => ({ method, path: directory }));
  }
  const served = metadataName(name, segments.length === 1);
  if (!served) return [];
  // Next.js adds a hash to metadata files under a group or slot, so their URL is not the file name.
  if (segments.slice(0, -1).some((segment) => isGroup(segment) || isSlot(segment))) {
    throw new Error(`${file}: metadata files under a route group or slot get a hashed URL`);
  }
  return [{ method: 'GET', path: `${directory === '/' ? '' : directory}/${served}` }];
}
