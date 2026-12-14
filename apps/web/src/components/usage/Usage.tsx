'use client';

import { useEffect } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { useDefaultApiKey } from '@/hooks/useDefaultApiKey';
import { shouldAutoCreateDefaultApiKeyOnUsage } from '@/hooks/useDefaultApiKey.shared';
import { GettingStarted } from '@/components/onboarding/GettingStarted';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import { UsageAnalytics } from './UsageAnalytics';

type TinybirdTraceListRow = { TraceId: string };

export default function Usage() {
  const sessionContext = useQuery(api.app.sessionContext);
  const apiKeys = useQuery(api.apiKeys.list);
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
      apiKeys ?? [],
      apiKeys !== undefined &&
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

  if (
    sessionContext === undefined ||
    (!onboardingCompleted && !tinybirdHasTraces && apiKeys === undefined)
  ) {
    return <AnalyticsSkeleton label="API usage" className="rounded-xl bg-card/40 p-6" />;
  }

  if (onboardingCompleted || tinybirdHasTraces) {
    return <UsageAnalytics />;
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
