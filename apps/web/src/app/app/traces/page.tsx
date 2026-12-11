import { preloadQuery } from 'convex/nextjs';
import { api } from '@trace-flow/convex/_generated/api';
import { getConvexToken } from '@/lib/convex';
import Traces from '@/components/traces/Traces';

export default async function TracesPage() {
  const token = await getConvexToken();
  const preloadedApiKeys = await preloadQuery(api.apiKeys.listAnalytics, {}, { token });

  return <Traces preloadedApiKeys={preloadedApiKeys} />;
}
