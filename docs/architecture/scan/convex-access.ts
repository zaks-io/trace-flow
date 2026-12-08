import { globSync } from 'node:fs';
import ts from 'typescript';
import { repoProgram } from './repo-program';
import { repoRoot } from './source-scan';

const convexDir = 'packages/convex';
export const convexApiPath = `${convexDir}/_generated/api.d.ts`;

export function convexProgram() {
  const paths = globSync(`${convexDir}/**/*.ts`, {
    cwd: repoRoot,
    exclude: ['**/node_modules', '**/_generated', '**/__tests__', '**/*.test.ts'],
  }).sort();
  return { paths, ...repoProgram(paths, `${convexDir}/tsconfig.json`) };
}

function isConvexDatabase(type: ts.Type): boolean {
  if (type.isUnionOrIntersection()) return type.types.some(isConvexDatabase);
  const symbol = type.getSymbol();
  return (
    (symbol?.name === 'GenericDatabaseReader' || symbol?.name === 'GenericDatabaseWriter') &&
    (symbol.declarations?.some((node) =>
      /\/node_modules\/convex\/(?:src|dist\/[^/]+)\/server\/database\.(?:d\.)?ts$/.test(
        node.getSourceFile().fileName,
      ),
    ) ??
      false)
  );
}

function literalStrings(type: ts.Type): string[] {
  const members = type.isUnion() ? type.types : [type];
  return members.every((member) => member.isStringLiteral())
    ? members.map((member) => member.value)
    : [];
}

function tableNames(
  argument: ts.Expression,
  checker: ts.TypeChecker,
  takesTable: boolean,
): string[] {
  if (ts.isStringLiteralLike(argument)) return [argument.text];
  const type = checker.getTypeAtLocation(argument);
  const constraint = checker.getBaseConstraintOfType(type) ?? type;
  const brand = constraint.getProperty('__tableName');
  if (!brand) return takesTable ? literalStrings(constraint) : [];
  const table = checker.getTypeOfSymbolAtLocation(brand, argument);
  return literalStrings(checker.getBaseConstraintOfType(table) ?? table);
}

function isGeneratedComponents(node: ts.Expression, checker: ts.TypeChecker): boolean {
  if (!ts.isIdentifier(node)) return false;
  const symbol = checker.getSymbolAtLocation(node);
  if (
    !symbol ||
    !symbol.declarations?.some(
      (decl) => ts.isImportSpecifier(decl) && !ts.isTypeOnlyImportOrExportDeclaration(decl),
    )
  ) {
    return false;
  }
  const target = checker.getAliasedSymbol(symbol);
  return (
    target.name === 'components' &&
    !!target.declarations?.some((decl) =>
      /\/_generated\/api\.(?:d\.)?[jt]s$/.test(decl.getSourceFile().fileName),
    )
  );
}

const readMethods = new Set(['query', 'get']);
const writeMethods = new Set(['insert', 'patch', 'replace', 'delete']);

/** Stands for a call that can reach every table, such as a delete through a generic `Id<TableNames>`. */
export const anyTable = '*';

export function convexAccess(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  schemaTables: ReadonlySet<string>,
) {
  if (!schemaTables.size) throw new Error('convexAccess needs the schema tables');
  const reads = new Set<string>();
  const writes = new Set<string>();
  const components = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && isGeneratedComponents(node.expression, checker)) {
      components.add(node.name.text);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name, expression: receiver } = node.expression;
      const access = readMethods.has(name.text)
        ? reads
        : writeMethods.has(name.text)
          ? writes
          : null;
      if (access && isConvexDatabase(checker.getTypeAtLocation(receiver))) {
        const argument = node.arguments[0];
        const takesTable = name.text === 'query' || name.text === 'insert';
        const tables = argument ? tableNames(argument, checker, takesTable) : [];
        if (!tables.length) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          throw new Error(
            `${source.fileName}:${line + 1}: cannot resolve table for db.${name.text}`,
          );
        }
        if ([...schemaTables].every((table) => tables.includes(table))) access.add(anyTable);
        else for (const table of tables) access.add(table);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { reads, writes, components };
}

/**
 * Installed components by the name `components.<name>` uses, mapped to their packages. Convex
 * names each one in the generated API, so renaming an import in convex.config.ts changes nothing.
 */
export function convexComponentPackages(api: ts.SourceFile) {
  const declaration = api.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .find((node) => ts.isIdentifier(node.name) && node.name.text === 'components');
  if (!declaration?.type || !ts.isTypeLiteralNode(declaration.type)) {
    throw new Error(`${api.fileName} does not declare components`);
  }
  const packages = new Map<string, string>();
  for (const member of declaration.type.members) {
    const name =
      member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
        ? member.name.text
        : undefined;
    const type = ts.isPropertySignature(member) ? member.type : undefined;
    const specifier =
      type &&
      ts.isImportTypeNode(type) &&
      ts.isLiteralTypeNode(type.argument) &&
      ts.isStringLiteral(type.argument.literal)
        ? type.argument.literal.text
        : undefined;
    const packageName = specifier && /^((?:@[^/]+\/)?[^/]+)\//.exec(specifier)?.[1];
    if (!name || !packageName) {
      throw new Error(`${api.fileName}: cannot read installed component ${member.getText(api)}`);
    }
    packages.set(name, packageName);
  }
  return packages;
}
