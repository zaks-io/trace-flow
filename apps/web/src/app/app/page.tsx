import { preloadQuery } from 'convex/nextjs';
import { api } from '@trace-flow/convex/_generated/api';
import { getConvexToken } from '@/lib/convex';
import { AgentAnalytics } from '@/components/agents/AgentAnalytics';
import { UsageNavigation } from '@/components/usage/UsageNavigation';
import Usage from '@/components/usage/Usage';

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  if ((await searchParams).view !== 'api') {
    return <AgentAnalytics overview />;
  }

  const token = await getConvexToken();
  const [preloadedApiKeys, preloadedAnalyticsApiKeys] = await Promise.all([
    preloadQuery(api.apiKeys.list, {}, { token }),
    preloadQuery(api.apiKeys.listAnalytics, {}, { token }),
  ]);

  return (
    <>
      <UsageNavigation />
      <Usage
        preloadedApiKeys={preloadedApiKeys}
        preloadedAnalyticsApiKeys={preloadedAnalyticsApiKeys}
      />
    </>
  );
}
