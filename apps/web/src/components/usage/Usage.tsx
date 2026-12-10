'use client';

import { useEffect } from 'react';
import { type Preloaded, useMutation, usePreloadedQuery, useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { useDefaultApiKey } from '@/hooks/useDefaultApiKey';
import { shouldAutoCreateDefaultApiKeyOnUsage } from '@/hooks/useDefaultApiKey.shared';
import { GettingStarted } from '@/components/onboarding/GettingStarted';
import { UsageAnalytics } from './UsageAnalytics';

type TinybirdTraceListRow = { TraceId: string };

function UsageLoadingState() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      Loading workspace...
    </div>
  );
}

export default function Usage({
  preloadedApiKeys,
  preloadedAnalyticsApiKeys,
}: {
  preloadedApiKeys: Preloaded<typeof api.apiKeys.list>;
  preloadedAnalyticsApiKeys: Preloaded<typeof api.apiKeys.listAnalytics>;
}) {
  const sessionContext = useQuery(api.app.sessionContext);
  const apiKeys = usePreloadedQuery(preloadedApiKeys);
  const onboardingCompleted = Boolean(sessionContext?.onboardingCompletedAt);
  const completeOnboarding = useMutation(api.auth.organizations.completeOnboarding);

  const firstTraceQuery = useTinybirdQuery<TinybirdTraceListRow>({
    pipe: 'traces_list',
    params: { limit: 1 },
    enabled: Boolean(sessionContext?.user) && !onboardingCompleted,
    pollInterval: 10_000,
    staleTime: 0,
  });

  const tinybirdHasTraces = (firstTraceQuery.data?.data?.length ?? 0) > 0;
  const firstTraceResolved = firstTraceQuery.data !== null || Boolean(firstTraceQuery.error);
  const { primaryApiKey, createdDefaultKey, isCreatingDefaultKey, defaultKeyError } =
    useDefaultApiKey(
      apiKeys,
      shouldAutoCreateDefaultApiKeyOnUsage({
        hasUser: Boolean(sessionContext?.user),
        onboardingCompleted,
        firstTraceResolved,
        tinybirdHasTraces,
      }),
    );

  useEffect(() => {
    if (tinybirdHasTraces && !onboardingCompleted) {
      completeOnboarding().catch((e) => console.error('Failed to complete onboarding:', e));
    }
  }, [tinybirdHasTraces, onboardingCompleted, completeOnboarding]);

  if (sessionContext === undefined) {
    return <UsageLoadingState />;
  }

  if (onboardingCompleted || tinybirdHasTraces) {
    return <UsageAnalytics preloadedApiKeys={preloadedAnalyticsApiKeys} />;
  }

  return (
    <GettingStarted
      apiKey={createdDefaultKey}
      existingKeyPrefix={primaryApiKey?.keyPrefix ?? null}
      isPreparingApiKey={isCreatingDefaultKey}
      apiKeyError={defaultKeyError}
      isWaitingForFirstTrace={
        !firstTraceQuery.error && (firstTraceQuery.isFetching || firstTraceQuery.isLoading)
      }
    />
  );
}
