import ts from 'typescript';

// Reads routes registered on Hono apps. A registration the scanner cannot read fails the test with
// its location instead of being skipped, so a new registration style cannot hide a route.

/** A path registered through a constant another module exports, under the app's base path. */
export interface ImportedPath {
  name: string;
  from: string;
  base: string;
}

export interface ScannedRoute {
  method: string;
  path: string | ImportedPath;
}

const honoMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'all']);
const docMethods = new Set(['doc', 'doc31']);
const honoClasses = new Set(['Hono', 'OpenAPIHono']);
const honoTypes = new Set([...honoClasses, 'HonoWithConvex']);
// Calls that return the app, so registrations can chain from them.
const chainable = new Set([
  ...honoMethods,
  ...docMethods,
  'on',
  'use',
  'onError',
  'notFound',
  'route',
  'mount',
  'openapi',
]);
// basePath returns a new app rather than changing this one, so it is read where its result is used.
const unsupported = new Set(['route', 'mount', 'openapi']);

function failAt(node: ts.Node, problem: string): never {
  const source = node.getSourceFile();
  const { line } = source.getLineAndCharacterOfPosition(node.getStart());
  throw new Error(
    `${source.fileName}:${line + 1}: ${problem}. Register the route with a literal path or teach scan/hono-routes.ts this form.`,
  );
}

function checkedSource(code: string, fileName: string) {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true);
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === fileName ? source : undefined),
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? code : undefined),
    writeFile: () => {},
    getDefaultLibFileName: () => 'lib.d.ts',
    getCurrentDirectory: () => '',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  const program = ts.createProgram([fileName], { noLib: true, noResolve: true, types: [] }, host);
  return { source: program.getSourceFile(fileName)!, checker: program.getTypeChecker() };
}

/** Hono's mergePath: how an app joins a registered path onto its base path, which starts as /. */
export const mergePath = (base: string, sub: string): string =>
  `${base.startsWith('/') ? '' : '/'}${base}${sub === '/' ? '' : `${base.endsWith('/') ? '' : '/'}${sub.startsWith('/') ? sub.slice(1) : sub}`}`;

/** Routes registered on a Hono app the file creates or receives as a parameter. */
export function honoRoutes(code: string, fileName = 'source.ts'): ScannedRoute[] {
  const { source, checker } = checkedSource(code, fileName);
  const prefixes = new Map<ts.Symbol, string>();
  const symbolOf = (node: ts.Node) => checker.getSymbolAtLocation(node);

  // The exported name an identifier refers to, so a renamed import still reads as Hono.
  const importedName = (node: ts.Identifier): string => {
    const declaration = symbolOf(node)?.declarations?.[0];
    return declaration && ts.isImportSpecifier(declaration)
      ? (declaration.propertyName ?? declaration.name).text
      : node.text;
  };
  const isHonoType = (type: ts.TypeNode | undefined): boolean =>
    !!type &&
    ts.isTypeReferenceNode(type) &&
    ts.isIdentifier(type.typeName) &&
    honoTypes.has(importedName(type.typeName));

  const literal = (node: ts.Expression | undefined, what: string): string => {
    if (node && ts.isStringLiteralLike(node)) return node.text;
    return failAt(node ?? source, `${what} is not a string literal`);
  };

  const path = (node: ts.Expression | undefined, base: string): string | ImportedPath => {
    if (node && ts.isStringLiteralLike(node)) return mergePath(base, node.text);
    if (!node || !ts.isIdentifier(node))
      return failAt(node ?? source, 'the route path is computed');
    const declaration = symbolOf(node)?.declarations?.[0];
    if (declaration && ts.isImportSpecifier(declaration)) {
      const from = declaration.parent.parent.parent.moduleSpecifier;
      return {
        name: (declaration.propertyName ?? declaration.name).text,
        from: literal(from as ts.Expression, 'the import'),
        base,
      };
    }
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const &&
      declaration.initializer &&
      ts.isStringLiteralLike(declaration.initializer)
    ) {
      return mergePath(base, declaration.initializer.text);
    }
    return failAt(node, `the route path ${node.text} is not a string constant`);
  };

  // The base path of the app an expression evaluates to, or undefined when it is not an app.
  const appPrefix = (node: ts.Expression): string | undefined => {
    if (ts.isIdentifier(node)) {
      const symbol = symbolOf(node);
      return symbol && prefixes.get(symbol);
    }
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      honoClasses.has(importedName(node.expression))
    ) {
      return '/';
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const call = node.expression.name.text;
      if (call !== 'basePath' && !chainable.has(call)) return undefined;
      const prefix = appPrefix(node.expression.expression);
      if (prefix === undefined || call !== 'basePath') return prefix;
      return mergePath(prefix, literal(node.arguments[0], 'the base path'));
    }
    return undefined;
  };

  const routes: ScannedRoute[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const created =
        ts.isVariableDeclaration(node) && node.initializer
          ? appPrefix(node.initializer)
          : undefined;
      const prefix = created ?? (isHonoType(node.type) ? '/' : undefined);
      const symbol = ts.isIdentifier(node.name) ? symbolOf(node.name) : undefined;
      if (prefix !== undefined && symbol) prefixes.set(symbol, prefix);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const call = node.expression.name.text;
      const prefix = appPrefix(node.expression.expression);
      if (prefix !== undefined) {
        const [first, second] = node.arguments;
        if (unsupported.has(call))
          failAt(node, `app.${call}() mounts routes the scanner cannot read`);
        if (docMethods.has(call)) routes.push({ method: 'GET', path: path(first, prefix) });
        if (honoMethods.has(call))
          routes.push({ method: call.toUpperCase(), path: path(first, prefix) });
        if (call === 'on') {
          const list = (arg: ts.Expression | undefined) =>
            arg && ts.isArrayLiteralExpression(arg) ? [...arg.elements] : [arg];
          for (const method of list(first)) {
            for (const target of list(second)) {
              routes.push({
                method: literal(method as ts.Expression, 'the method').toUpperCase(),
                path: path(target as ts.Expression, prefix),
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return routes;
}
