import { redirect } from 'next/navigation';
import { preloadQuery } from 'convex/nextjs';
import { api } from '@trace-flow/convex/_generated/api';
import { getSession } from '@/lib/auth0';
import { readServerOnboardingEnv, resolveOnboardingEndpoints } from '@/lib/onboarding-endpoints';
import { AppLayoutClient } from './AppLayoutClient';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();

  if (!session) {
    redirect('/auth/login?returnTo=/app');
  }

  const token = session.tokenSet?.idToken;
  const cacheUserId = session.user.sub;
  if (!token || !cacheUserId) {
    redirect('/auth/login?returnTo=/app');
  }

  const preloadedSessionContext = await preloadQuery(api.app.sessionContext, {}, { token }).catch(
    (e: unknown) => {
      console.warn('[SSR] Failed to preload sessionContext:', e);
      return null;
    },
  );

  const onboardingEndpoints = resolveOnboardingEndpoints(readServerOnboardingEnv());

  return (
    <AppLayoutClient
      preloadedSessionContext={preloadedSessionContext}
      cacheUserId={cacheUserId}
      onboardingEndpoints={onboardingEndpoints}
    >
      {children}
    </AppLayoutClient>
  );
}
