'use client';

import { createContext, useContext, type ReactNode } from 'react';
import {
  readClientOnboardingEnv,
  resolveOnboardingEndpoints,
  type OnboardingEndpoints,
} from '@/lib/onboarding-endpoints';

const OnboardingEndpointsContext = createContext<OnboardingEndpoints | null>(null);

export function OnboardingEndpointsProvider({
  value,
  children,
}: {
  value: OnboardingEndpoints;
  children: ReactNode;
}) {
  return (
    <OnboardingEndpointsContext.Provider value={value}>
      {children}
    </OnboardingEndpointsContext.Provider>
  );
}

export function useOnboardingEndpoints(): OnboardingEndpoints {
  const fromContext = useContext(OnboardingEndpointsContext);
  if (fromContext) return fromContext;
  return resolveOnboardingEndpoints(readClientOnboardingEnv());
}
