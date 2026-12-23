// Workers appends the R2 code to a generic Error message.
// https://developers.cloudflare.com/r2/api/error-codes/
const putErrors = new Map([
  ['10001', 'InternalError'],
  ['10002', 'Unauthorized'],
  ['10003', 'AccessDenied'],
  ['10006', 'NoSuchBucket'],
  ['10012', 'MetadataTooLarge'],
  ['10013', 'IncompleteBody'],
  ['10020', 'InvalidObjectName'],
  ['10031', 'PreconditionFailed'],
  ['10043', 'ServiceUnavailable'],
  ['10054', 'ClientDisconnect'],
  ['10058', 'TooManyRequests'],
  ['10069', 'ObjectLockedByBucketPolicy'],
  ['100100', 'EntityTooLarge'],
]);

export function deliveryErrorType(error: unknown): string {
  if (
    error instanceof Error &&
    typeof error.message === 'string' &&
    error.message.startsWith('put: ')
  ) {
    const code = / \((\d{5,6})\)$/.exec(error.message)?.[1];
    const type = code && putErrors.get(code);
    if (type) return type;
  }
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof DOMException) {
    if (error.name === 'TimeoutError') return 'TimeoutError';
    if (error.name === 'AbortError') return 'AbortError';
    return 'DOMException';
  }
  return error instanceof Error ? 'Error' : 'UnknownError';
}
