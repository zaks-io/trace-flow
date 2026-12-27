import { useEffect, useRef, useState } from 'react';
import { useConvexAuth, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '@trace-flow/convex/_generated/api';

type Outcome = FunctionReturnType<typeof api.recap.ensure> | 'error';

/**
 * Asks for the signed-in person's recap once per visit. The server decides whether there is
 * anything to do, so calling this from more than one place is harmless.
 */
export function useEnsureRecap(ready = true) {
  const { isAuthenticated } = useConvexAuth();
  const ensure = useMutation(api.recap.ensure);
  const asked = useRef(false);
  const [outcome, setOutcome] = useState<Outcome>();

  const ask = (retry?: boolean) =>
    ensure({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, retry }).then(
      setOutcome,
      (error: unknown) => {
        setOutcome('error');
        throw error;
      },
    );

  useEffect(() => {
    if (!ready || !isAuthenticated || asked.current) return;
    asked.current = true;
    void ask();
  });

  return { outcome, retry: () => ask(true) };
}
