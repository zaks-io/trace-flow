import { globSync } from 'node:fs';
import ts from 'typescript';
import { repoProgram } from './repo-program';
import { repoRoot } from './source-scan';

const convexDir = 'packages/convex';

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

export function convexAccess(source: ts.SourceFile, checker: ts.TypeChecker) {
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
        for (const table of tables) access.add(table);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { reads, writes, components };
}

export function convexComponentPackages(program: ReturnType<typeof convexProgram>) {
  const config = program.sourceFile(`${convexDir}/convex.config.ts`);
  const packages = new Map<string, string>();
  for (const statement of config.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) {
      continue;
    }
    const {
      expression,
      arguments: [component, options],
    } = statement.expression;
    if (
      !ts.isPropertyAccessExpression(expression) ||
      expression.name.text !== 'use' ||
      !component
    ) {
      continue;
    }
    const clause = program.checker
      .getSymbolAtLocation(component)
      ?.declarations?.find(ts.isImportClause);
    if (!clause?.name || clause.isTypeOnly || !ts.isStringLiteral(clause.parent.moduleSpecifier)) {
      continue;
    }
    const packageName = /^((?:@[^/]+\/)?[^/]+)\/convex\.config(?:\.[\w.]+)?$/.exec(
      clause.parent.moduleSpecifier.text,
    )?.[1];
    if (!packageName) continue;
    const nameOption =
      options && ts.isObjectLiteralExpression(options)
        ? options.properties.find(
            (prop) =>
              prop.name &&
              (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
              prop.name.text === 'name',
          )
        : undefined;
    let name = clause.name.text;
    if (nameOption) {
      if (!ts.isPropertyAssignment(nameOption) || !ts.isStringLiteral(nameOption.initializer)) {
        throw new Error(`Cannot resolve the installed Convex component name for ${packageName}`);
      }
      name = nameOption.initializer.text;
    }
    if (packages.has(name)) throw new Error(`Multiple Convex components installed as ${name}`);
    packages.set(name, packageName);
  }
  return packages;
}
