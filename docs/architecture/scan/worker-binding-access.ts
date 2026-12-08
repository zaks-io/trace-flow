import { relative } from 'node:path';
import ts from 'typescript';
import { repoRoot } from './source-scan';
import {
  bindingPropertyName,
  bindingType,
  typeMembers,
  unwrapExpression,
} from './worker-binding-types';
import type { WorkerBinding } from './wrangler-config';

interface BindingUse {
  bindings: WorkerBinding[];
  type: string;
  method: string;
  location: string;
}

interface WorkerBindingFile {
  names: ReadonlySet<string>;
  uses: BindingUse[];
}

const namespaceFactories = new Set([
  'idFromName',
  'idFromString',
  'get',
  'getByName',
  'newUniqueId',
]);
const readMethods = new Set(['get', 'head', 'list', 'getWithMetadata']);
const writeMethods = new Set(['put', 'delete', 'createMultipartUpload', 'resumeMultipartUpload']);

export function resolveBindingUse(use: BindingUse, names: ReadonlySet<string>) {
  const bindings =
    use.bindings.length <= 1
      ? use.bindings
      : use.bindings.filter((binding) => names.has(binding.name));
  if (!bindings.length)
    throw new Error(
      `${use.location}: cannot resolve a Worker binding for ${use.type}.${use.method}`,
    );
  return bindings.map((binding) => ({
    binding,
    ...classify(binding, use.method, use.location),
  }));
}

function classify(binding: WorkerBinding, method: string, location: string) {
  switch (binding.kind) {
    case 'bucket':
    case 'keyValue':
      if (readMethods.has(method)) return { kind: null, label: 'reads' };
      if (writeMethods.has(method)) return { kind: null, label: 'writes' };
      throw new Error(`${location}: cannot classify ${binding.name}.${method} as a read or write`);
    case 'queue':
      return { kind: 'async', label: 'sends messages' };
    case 'service':
      return { kind: 'rpc', label: 'calls' };
    case 'durableObject':
      return method === 'fetch'
        ? { kind: null, label: 'calls fetch' }
        : { kind: 'rpc', label: 'calls' };
    case 'rateLimiter':
      return { kind: null, label: 'checks the rate limit' };
    case 'analytics':
      return { kind: null, label: 'writes datapoints' };
  }
}

export function workerBindingAccess(
  sources: ReadonlyMap<string, ts.SourceFile>,
  checker: ts.TypeChecker,
  bindings: WorkerBinding[],
): Map<string, WorkerBindingFile> {
  const byName = new Map(bindings.map((binding) => [binding.name, binding]));
  const namedTypes = new Map<WorkerBinding, Set<ts.Type>>();
  const wiredTypes = new Map<ts.Symbol, Map<WorkerBinding, string>>();
  const wiring: { value: ts.Expression; target: ts.Symbol }[] = [];
  const inputs = new Map<
    string,
    {
      names: Set<string>;
      calls: ts.CallExpression[];
      libraryArguments: ts.Expression[];
    }
  >();

  function location(node: ts.Node) {
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    return `${relative(repoRoot, file.fileName)}:${line + 1}`;
  }

  function isLibrary(node: ts.Node) {
    return node.getSourceFile().fileName.split('/').includes('node_modules');
  }

  function repository(node: ts.Node) {
    const file = relative(repoRoot, node.getSourceFile().fileName);
    return !file.startsWith('..') && !isLibrary(node);
  }

  function namedBinding(value: ts.Expression) {
    const name = bindingPropertyName(value);
    return name ? byName.get(name) : undefined;
  }

  function receiverBinding(value: ts.Expression) {
    const direct = namedBinding(value);
    if (direct) return direct;
    const expression = unwrapExpression(value);
    if (!ts.isIdentifier(expression)) return;
    const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return namedBinding(declaration.initializer);
  }

  function recordType(binding: WorkerBinding, type: ts.Type) {
    const types = namedTypes.get(binding) ?? new Set<ts.Type>();
    for (const member of typeMembers(type)) {
      const known = bindingType(checker, member);
      if (known?.kind === binding.kind && known.argument) types.add(known.argument);
    }
    namedTypes.set(binding, types);
  }

  function considerWiring(value: ts.Expression) {
    const contextual = checker.getContextualType(value);
    if (!contextual) return;
    for (const type of typeMembers(contextual)) {
      if (bindingType(checker, type)) continue;
      const target = type.aliasSymbol ?? type.getSymbol();
      if (target?.declarations?.some(repository)) wiring.push({ value, target });
    }
  }

  for (const [path, source] of sources) {
    const names = new Set<string>();
    const calls: ts.CallExpression[] = [];
    const libraryArguments: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const binding = namedBinding(node);
        if (binding) {
          names.add(binding.name);
          recordType(binding, checker.getTypeAtLocation(node));
        }
      }
      if (ts.isPropertySignature(node) && ts.isIdentifier(node.name)) {
        const binding = byName.get(node.name.text);
        if (binding) recordType(binding, checker.getTypeAtLocation(node));
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        if (ts.isCallExpression(node)) calls.push(node);
        if (node.arguments?.length) {
          const declaration = checker.getResolvedSignature(node)?.declaration;
          if (declaration && repository(declaration)) node.arguments.forEach(considerWiring);
          else if (declaration && isLibrary(declaration)) libraryArguments.push(...node.arguments);
        }
      } else if (ts.isPropertyAssignment(node)) {
        considerWiring(node.initializer);
      } else if (ts.isShorthandPropertyAssignment(node)) {
        considerWiring(node.name);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    inputs.set(path, { names, calls, libraryArguments });
  }

  function matchesType(binding: WorkerBinding, argument: ts.Type) {
    if (binding.kind === 'durableObject' || binding.kind === 'service') {
      const className = argument.getSymbol()?.name;
      const target = binding.kind === 'service' ? binding.entrypoint : binding.target;
      if (className && className === target) return true;
    }
    return [...(namedTypes.get(binding) ?? [])].some((type) =>
      binding.kind === 'queue' ? checker.isTypeAssignableTo(argument, type) : argument === type,
    );
  }

  function typeCandidates(value: ts.Expression) {
    const type = checker.getTypeAtLocation(value);
    const candidates = new Set<WorkerBinding>();
    let recognized = false;
    for (const member of typeMembers(type)) {
      const known = bindingType(checker, member);
      if (known) {
        recognized = true;
        for (const binding of bindings) {
          if (
            binding.kind === known.kind &&
            (!known.argument || matchesType(binding, known.argument))
          )
            candidates.add(binding);
        }
      } else {
        const symbol = member.aliasSymbol ?? member.getSymbol();
        const mappings = symbol && wiredTypes.get(symbol);
        if (mappings) {
          recognized = true;
          for (const binding of mappings.keys()) candidates.add(binding);
        }
      }
    }
    return recognized ? [...candidates] : undefined;
  }

  function candidates(value: ts.Expression) {
    const binding = receiverBinding(value);
    return binding ? [binding] : typeCandidates(value);
  }

  // Interfaces can forward bindings to other interfaces in any source order.
  for (let changed = true; changed;) {
    changed = false;
    for (const { target, value } of wiring) {
      for (const binding of candidates(value) ?? []) {
        const mapped = wiredTypes.get(target) ?? new Map<WorkerBinding, string>();
        if (mapped.has(binding)) continue;
        const existing = [...mapped].find(([other]) => other.kind !== binding.kind);
        if (existing)
          throw new Error(
            `${target.name} receives both ${existing[0].kind} at ${existing[1]} and ${binding.kind} at ${location(value)}`,
          );
        mapped.set(binding, location(value));
        wiredTypes.set(target, mapped);
        changed = true;
      }
    }
  }

  const files = new Map<string, WorkerBindingFile>();
  for (const [path, { names, calls, libraryArguments }] of inputs) {
    const uses: BindingUse[] = [];
    function record(value: ts.Expression, method: string, call: ts.Node) {
      const matches = candidates(value);
      if (matches)
        uses.push({
          bindings: matches,
          method,
          location: location(call),
          type: checker.typeToString(checker.getTypeAtLocation(value)),
        });
    }
    for (const call of calls) {
      const callee = unwrapExpression(call.expression);
      const method = bindingPropertyName(callee);
      if (
        !method ||
        !(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
      )
        continue;
      const receiver = callee.expression;
      const namespace =
        namedBinding(receiver)?.kind === 'durableObject' ||
        typeMembers(checker.getTypeAtLocation(receiver)).some(
          (type) => bindingType(checker, type)?.typeName === 'DurableObjectNamespace',
        );
      if (namespace) {
        if (namespaceFactories.has(method)) continue;
        throw new Error(
          `${location(call)}: cannot classify Durable Object namespace method ${method}`,
        );
      }
      record(receiver, method, call);
    }
    for (const value of libraryArguments) record(value, 'library call', value);
    files.set(path, { names, uses });
  }
  return files;
}
