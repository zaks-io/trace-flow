import { preloadQuery } from 'convex/nextjs';
import { api } from '@trace-flow/convex/_generated/api';
import { getConvexToken } from '@/lib/convex';
import CostAlerts from '@/components/alerts/CostAlerts';

export default async function AlertsPage() {
  const token = await getConvexToken();
  const preloadedCostAlerts = await preloadQuery(api.costAlerts.listForCurrentOrg, {}, { token });

  return <CostAlerts preloadedSettings={preloadedCostAlerts} />;
}
