import { HTTP } from '@trace-flow/otel-conventions';
import { readStoredNumber } from './requestUsage';

export const NO_HTTP_STATUS = 'No HTTP status was recorded.';

/** The recorded HTTP status, or null when none was stored or the stored value is not one. */
export function readHttpStatus(attrs: Record<string, string>): number | null {
  const status = readStoredNumber(attrs, HTTP.RESPONSE_STATUS_CODE);
  return status !== null && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}
