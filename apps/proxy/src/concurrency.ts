/**
 * Cloudflare Workers limits simultaneous outbound connections waiting on headers to six per
 * invocation, so sweep and alarm cleanup bound concurrent R2 / Durable Object calls to this cap.
 */
export const OUTBOUND_CONCURRENCY = 6;

/**
 * Runs `work` over `items` with at most `limit` calls in flight. On the first rejection, stops
 * dispatching remaining items, lets in-flight calls settle without unhandled rejections, and
 * rethrows the first error.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`Concurrency limit must be a positive integer, got ${limit}`);
  }
  if (items.length === 0) return;

  let cursor = 0;
  let aborted = false;
  let firstError: unknown;

  const runWorker = async (): Promise<void> => {
    while (!aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        await work(items[index]!);
      } catch (error) {
        if (!aborted) {
          aborted = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  if (aborted) throw firstError;
}
