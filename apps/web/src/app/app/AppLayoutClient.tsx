'use client';

import { type Preloaded, useConvexAuth, usePreloadedQuery, useQuery } from 'convex/react';
import { type FunctionReturnType } from 'convex/server';
import { api } from '@trace-flow/convex/_generated/api';
import { Providers } from '@/components/providers/Providers';
import { QueryCacheProvider } from '@/components/providers/QueryCacheProvider';
import { AppSidebar } from '@/components/AppSidebar';
import { AdminProvider } from '@/components/admin/AdminContext';
import { AnalystProvider } from '@/components/analyst/AnalystContext';
import { AnalystSidebar } from '@/components/analyst/AnalystSidebar';
import { OnboardingEndpointsProvider } from '@/components/onboarding/OnboardingEndpointsContext';
import type { OnboardingEndpoints } from '@/lib/onboarding-endpoints';
import { SidebarProvider, SidebarInset } from '@/components/ui/sidebar';
import { EnsureRecap } from '@/components/recap/EnsureRecap';
import { useUserInitialization } from '@/hooks/useUserInitialization';
import { Loader2 } from 'lucide-react';
import { hasProFeatures } from '@trace-flow/types';

type SessionContext = typeof api.app.sessionContext;

function FullScreenSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
    </div>
  );
}

function RequireAuth({
  children,
  hasPreloadedData,
}: {
  children: React.ReactNode;
  hasPreloadedData: boolean;
}) {
  const { isLoading, isAuthenticated } = useConvexAuth();

  if (isLoading) {
    // If we have preloaded data, render immediately — auth will resolve in the background
    if (hasPreloadedData) return <>{children}</>;
    return <FullScreenSpinner />;
  }

  // Auth hook handles the redirect — show loading while it happens
  if (!isAuthenticated) return <FullScreenSpinner />;

  return <>{children}</>;
}

function AppLayoutInnerWithPreload({
  preloadedSessionContext,
  cacheUserId,
  children,
}: {
  preloadedSessionContext: Preloaded<SessionContext>;
  cacheUserId: string;
  children: React.ReactNode;
}) {
  const data = usePreloadedQuery(preloadedSessionContext);
  return (
    <AppLayoutContent data={data} cacheUserId={cacheUserId}>
      {children}
    </AppLayoutContent>
  );
}

function AppLayoutInnerWithQuery({
  cacheUserId,
  children,
}: {
  cacheUserId: string;
  children: React.ReactNode;
}) {
  const data = useQuery(api.app.sessionContext);

  if (data === undefined) {
    return <FullScreenSpinner />;
  }

  return (
    <AppLayoutContent data={data} cacheUserId={cacheUserId}>
      {children}
    </AppLayoutContent>
  );
}

function AppLayoutContent({
  data,
  cacheUserId,
  children,
}: {
  data: FunctionReturnType<SessionContext>;
  cacheUserId: string;
  children: React.ReactNode;
}) {
  useUserInitialization();
  const analystEnabled =
    hasProFeatures(data.subscription?.tier) && data.subscription?.status === 'active';
  const cacheIdentity = JSON.stringify([cacheUserId, data.user?.orgId ?? null]);

  return (
    <QueryCacheProvider
      key={cacheIdentity}
      identity={cacheIdentity}
      fallback={<FullScreenSpinner />}
    >
      {data.user?.orgId && <EnsureRecap />}
      <AdminProvider value={data.isAdmin}>
        <AnalystProvider enabled={analystEnabled}>
          <SidebarProvider>
            <AppSidebar isAdmin={data.isAdmin} />
            <div className="flex min-w-0 flex-1">
              <SidebarInset>
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-6 lg:p-8">
                  {children}
                </div>
              </SidebarInset>
              {analystEnabled && <AnalystSidebar />}
            </div>
          </SidebarProvider>
        </AnalystProvider>
      </AdminProvider>
    </QueryCacheProvider>
  );
}

interface AppLayoutClientProps {
  preloadedSessionContext: Preloaded<SessionContext> | null;
  cacheUserId: string;
  onboardingEndpoints: OnboardingEndpoints;
  children: React.ReactNode;
}

export function AppLayoutClient({
  preloadedSessionContext,
  cacheUserId,
  onboardingEndpoints,
  children,
}: AppLayoutClientProps) {
  return (
    <OnboardingEndpointsProvider value={onboardingEndpoints}>
      <Providers>
        <RequireAuth hasPreloadedData={preloadedSessionContext !== null}>
          {preloadedSessionContext ? (
            <AppLayoutInnerWithPreload
              preloadedSessionContext={preloadedSessionContext}
              cacheUserId={cacheUserId}
            >
              {children}
            </AppLayoutInnerWithPreload>
          ) : (
            <AppLayoutInnerWithQuery cacheUserId={cacheUserId}>{children}</AppLayoutInnerWithQuery>
          )}
        </RequireAuth>
      </Providers>
    </OnboardingEndpointsProvider>
  );
}
