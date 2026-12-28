import { useEffect, useRef, useState } from 'react';
import * as Sentry from '@sentry/nextjs';
import { useConvexAuth, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '@trace-flow/convex/_generated/api';

export type Outcome = FunctionReturnType<typeof api.recap.ensure> | 'error';

/**
 * Asks for the signed-in person's recap once per mount. The server decides whether there is
 * anything to do, so calling this from more than one place is harmless.
 */
export function useEnsureRecap() {
  const { isAuthenticated } = useConvexAuth();
  const ensure = useMutation(api.recap.ensure);
  const asked = useRef(false);
  const [outcome, setOutcome] = useState<Outcome>();

  const ask = async (retry?: boolean): Promise<Outcome> => {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const result = await ensure({ timeZone, retry }).catch((error: unknown) => {
      Sentry.captureException(error);
      return 'error' as const;
    });
    setOutcome(result);
    return result;
  };

  useEffect(() => {
    if (!isAuthenticated || asked.current) return;
    asked.current = true;
    void ask();
  });

  return { outcome, retry: () => ask(true) };
}
