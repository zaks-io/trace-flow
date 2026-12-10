import { ANALYTICS_KEY_PATTERN } from '@trace-flow/utils';

export function sanitizeAnalyticsKeyIds(ids: string[]): string[] {
  return ids.filter((id) => ANALYTICS_KEY_PATTERN.test(id));
}

export const NORMALIZED_API_KEY_SQL = 'ApiKey';

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
}
