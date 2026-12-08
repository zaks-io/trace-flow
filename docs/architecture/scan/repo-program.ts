import { join, relative } from 'node:path';
import ts from 'typescript';
import { repoRoot } from './source-scan';

/**
 * Resolves code dependencies between repository files the way the build does: TypeScript reads the
 * repository tsconfig.json and follows package exports, subpaths and re-exports. Only values count,
 * because type-only imports and exports load no code. Paths are repository-relative.
 */
export function repoProgram(entries: string[], configPath = 'tsconfig.json') {
  const config = ts.getParsedCommandLineOfConfigFile(join(repoRoot, configPath), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (!config) throw new Error(`Could not read ${configPath}`);
  const program = ts.createProgram(
    entries.map((path) => join(repoRoot, path)),
    { ...config.options, noEmit: true, ...(configPath === 'tsconfig.json' ? { types: [] } : {}) },
  );
  const checker = program.getTypeChecker();

  const sourceFile = (path: string): ts.SourceFile => {
    const source = program.getSourceFile(join(repoRoot, path));
    if (!source) throw new Error(`TypeScript could not load ${path}`);
    return source;
  };
  const repositoryPaths = (files: string[]): string[] => [
    ...new Set(
      files
        .map((file) => relative(repoRoot, file))
        .filter((file) => !file.startsWith('..') && !file.includes('node_modules')),
    ),
  ];

  // The declaration a symbol stands for, or nothing when it only names a type.
  const valueTarget = (symbol: ts.Symbol | undefined): ts.Symbol | undefined => {
    if (!symbol || symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return;
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return target.flags & ts.SymbolFlags.Value ? target : undefined;
  };
  const declaringFiles = (symbol: ts.Symbol | undefined): string[] =>
    (valueTarget(symbol)?.declarations ?? []).map((node) => node.getSourceFile().fileName);
  const moduleExports = (module: ts.Symbol | undefined): ts.Symbol[] =>
    module ? checker.getExportsOfModule(module) : [];

  /** The repository files that declare the values a file imports. */
  const importedFiles = (path: string): string[] =>
    repositoryPaths(
      sourceFile(path)
        .statements.filter(ts.isImportDeclaration)
        .flatMap((statement) => {
          const clause = statement.importClause;
          if (clause?.isTypeOnly) return [];
          const bindings = clause?.namedBindings;
          // A side-effect or namespace import can reach every value the module exports.
          if (!clause || (bindings && ts.isNamespaceImport(bindings))) {
            return moduleExports(checker.getSymbolAtLocation(statement.moduleSpecifier)).flatMap(
              declaringFiles,
            );
          }
          return [
            ...(clause.name ? declaringFiles(checker.getSymbolAtLocation(clause.name)) : []),
            ...(bindings && ts.isNamedImports(bindings)
              ? bindings.elements.flatMap((element) =>
                  element.isTypeOnly
                    ? []
                    : declaringFiles(checker.getSymbolAtLocation(element.name)),
                )
              : []),
          ];
        }),
    );

  return {
    checker,
    sourceFile,
    importedFiles,

    /** The repository file that declares the value a module exports under `name`. */
    exportedFrom(path: string, name: string): string | undefined {
      const exported = moduleExports(checker.getSymbolAtLocation(sourceFile(path))).find(
        (symbol) => symbol.name === name,
      );
      return repositoryPaths(declaringFiles(exported))[0];
    },

    /** Every repository file a file's code loads, without passing through `boundaries`. */
    runtimeDependencies(path: string, boundaries: ReadonlySet<string>): string[] {
      const reached = new Set<string>();
      const pending = [path];
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        for (const file of importedFiles(next)) {
          if (file === path || reached.has(file) || boundaries.has(file)) continue;
          reached.add(file);
          pending.push(file);
        }
      }
      return [...reached];
    },
  };
}
