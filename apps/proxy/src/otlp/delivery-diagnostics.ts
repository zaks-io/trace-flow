// Workers appends the R2 code to a generic Error message.
// https://developers.cloudflare.com/r2/api/error-codes/
const putErrors = new Map([
  [0, 'R2UnspecifiedError'],
  [10001, 'InternalError'],
  [10002, 'Unauthorized'],
  [10003, 'AccessDenied'],
  [10006, 'NoSuchBucket'],
  [10012, 'MetadataTooLarge'],
  [10013, 'IncompleteBody'],
  [10020, 'InvalidObjectName'],
  [10031, 'PreconditionFailed'],
  [10043, 'ServiceUnavailable'],
  [10054, 'ClientDisconnect'],
  [10058, 'TooManyRequests'],
  [10069, 'ObjectLockedByBucketPolicy'],
  [100100, 'EntityTooLarge'],
]);

export function deliveryErrorDiagnostics(error: unknown): { errorType: string; r2Code?: number } {
  if (error instanceof Error && typeof error.message === 'string') {
    const { message } = error;
    if (message.startsWith('put: ')) {
      const r2Code = Number(/ \((\d+)\)$/.exec(message)?.[1]);
      if (Number.isSafeInteger(r2Code)) {
        return { errorType: putErrors.get(r2Code) ?? 'R2UnlistedError', r2Code };
      }
    }
    if (message === 'Network connection lost.') return { errorType: 'NetworkConnectionLost' };
    if (message.startsWith('internal error; reference = '))
      return { errorType: 'RuntimeInternalError' };
    if (message.startsWith('Trace delivery key collision: '))
      return { errorType: 'DeliveryKeyCollision' };
  }
  if (error instanceof TypeError) return { errorType: 'TypeError' };
  if (error instanceof RangeError) return { errorType: 'RangeError' };
  if (error instanceof DOMException) {
    if (error.name === 'TimeoutError') return { errorType: 'TimeoutError' };
    if (error.name === 'AbortError') return { errorType: 'AbortError' };
    return { errorType: 'DOMException' };
  }
  return { errorType: error instanceof Error ? 'Error' : 'UnknownError' };
}
