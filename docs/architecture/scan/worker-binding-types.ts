import ts from 'typescript';
import type { WorkerBinding } from './wrangler-config';

const cloudflareKinds = new Map<string, WorkerBinding['kind']>([
  ['R2Bucket', 'bucket'],
  ['KVNamespace', 'keyValue'],
  ['Queue', 'queue'],
  ['DurableObjectNamespace', 'durableObject'],
  ['DurableObjectStub', 'durableObject'],
  ['RateLimit', 'rateLimiter'],
  ['AnalyticsEngineDataset', 'analytics'],
  ['Fetcher', 'service'],
  ['Service', 'service'],
]);

export function bindingType(checker: ts.TypeChecker, input: ts.Type) {
  const type =
    input.flags & ts.TypeFlags.TypeParameter
      ? (checker.getBaseConstraintOfType(input) ?? input)
      : input;
  const symbol = [type.aliasSymbol, type.getSymbol()].find(
    (candidate) =>
      candidate &&
      cloudflareKinds.has(candidate.name) &&
      candidate.declarations?.some((node) =>
        /\/node_modules\/@cloudflare\/workers-types\//.test(node.getSourceFile().fileName),
      ),
  );
  if (!symbol) return;
  const reference =
    type.flags & ts.TypeFlags.Object &&
    (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference
      ? (type as ts.TypeReference)
      : undefined;
  const argument = ((symbol === type.aliasSymbol ? type.aliasTypeArguments : undefined) ??
    (reference && checker.getTypeArguments(reference)))?.[0];
  return {
    kind: cloudflareKinds.get(symbol.name)!,
    argument:
      argument &&
      !(argument.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Undefined))
        ? argument
        : undefined,
    typeName: symbol.name,
  };
}

export function typeMembers(type: ts.Type) {
  return type.isUnion() ? type.types : [type];
}

export function unwrapExpression(expression: ts.Expression): ts.Expression {
  return ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isParenthesizedExpression(expression) ||
    ts.isSatisfiesExpression(expression)
    ? unwrapExpression(expression.expression)
    : expression;
}

export function bindingPropertyName(expression: ts.Expression) {
  const value = unwrapExpression(expression);
  if (ts.isPropertyAccessExpression(value)) return value.name.text;
  if (ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression))
    return value.argumentExpression.text;
  return undefined;
}
