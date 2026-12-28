'use client';

import { Activity, useEffect } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { useDefaultApiKey } from '@/hooks/useDefaultApiKey';
import { shouldAutoCreateDefaultApiKeyOnUsage } from '@/hooks/useDefaultApiKey.shared';
import { GettingStarted } from '@/components/onboarding/GettingStarted';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import { UsageAnalytics } from './UsageAnalytics';

type TinybirdTraceListRow = { TraceId: string };

export default function Usage({ active = true }: { active?: boolean }) {
  const sessionContext = useQuery(api.app.sessionContext);
  const apiKeys = useQuery(api.apiKeys.list);
  const onboardingCompleted = Boolean(sessionContext?.onboardingCompletedAt);
  const completeOnboarding = useMutation(api.auth.organizations.completeOnboarding);

  // Pass after_received_at: 0 so pipes-api treats this onboarding check as a live
  // read (TTL 0) while preserving row-level api_keys and retention_days filters.
  const firstTraceQuery = useTinybirdQuery<TinybirdTraceListRow>({
    pipe: 'traces_list',
    params: { limit: 1, after_received_at: 0 },
    enabled: active && Boolean(sessionContext?.user) && !onboardingCompleted,
    pollInterval: 10_000,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  const tinybirdHasTraces = (firstTraceQuery.data?.data?.length ?? 0) > 0;
  const firstTraceResolved = firstTraceQuery.data !== null || Boolean(firstTraceQuery.error);
  const { primaryApiKey, createdDefaultKey, isCreatingDefaultKey, defaultKeyError } =
    useDefaultApiKey(
      apiKeys ?? [],
      active &&
        apiKeys !== undefined &&
        shouldAutoCreateDefaultApiKeyOnUsage({
          hasUser: Boolean(sessionContext?.user),
          onboardingCompleted,
          firstTraceResolved,
          tinybirdHasTraces,
        }),
    );

  useEffect(() => {
    if (active && tinybirdHasTraces && !onboardingCompleted) {
      completeOnboarding().catch((e) => console.error('Failed to complete onboarding:', e));
    }
  }, [active, tinybirdHasTraces, onboardingCompleted, completeOnboarding]);

  if (
    sessionContext === undefined ||
    (!onboardingCompleted && !tinybirdHasTraces && apiKeys === undefined)
  ) {
    return active && <AnalyticsSkeleton label="API usage" className="rounded-xl bg-card/40 p-6" />;
  }

  if (onboardingCompleted || tinybirdHasTraces) {
    return <UsageAnalytics active={active} />;
  }

  return (
    <Activity mode={active ? 'visible' : 'hidden'}>
      <GettingStarted
        apiKey={createdDefaultKey}
        existingKeyPrefix={primaryApiKey?.keyPrefix ?? null}
        isPreparingApiKey={isCreatingDefaultKey}
        apiKeyError={defaultKeyError}
        isWaitingForFirstTrace={firstTraceQuery.isFetching || firstTraceQuery.isLoading}
        firstTraceError={firstTraceQuery.error ? firstTraceQuery.error.message : null}
        onCheckFirstTrace={() => void firstTraceQuery.refetch()}
      />
    </Activity>
  );
}
