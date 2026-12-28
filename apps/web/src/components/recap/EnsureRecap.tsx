'use client';

import { useEnsureRecap } from './useEnsureRecap';

/** Starts the signed-in person's recap. Mount it again when they switch organization. */
export function EnsureRecap() {
  useEnsureRecap();
  return null;
}
