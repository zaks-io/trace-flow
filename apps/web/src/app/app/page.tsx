'use client';

import { Activity, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { AgentAnalytics } from '@/components/agents/AgentAnalytics';
import { agentsHref, readAgentFilters } from '@/components/agents/useAgentFilters';
import { RecapInvitation } from '@/components/recap/RecapInvitation';
import { UsageNavigation } from '@/components/usage/UsageNavigation';
import Usage from '@/components/usage/Usage';

export default function DashboardPage() {
  const params = useSearchParams();
  const api = params.get('view') === 'api';
  return (
    <>
      <RecapInvitation />
      <UsageNavigation agentsLink={api ? undefined : agentsHref(readAgentFilters(params, true))} />
      <VisitedView active={!api}>
        <Activity mode={api ? 'hidden' : 'visible'}>
          <AgentAnalytics overview />
        </Activity>
      </VisitedView>
      <VisitedView active={api}>
        <Usage active={api} />
      </VisitedView>
    </>
  );
}

// Avoid starting subscriptions for tabs the user has never opened.
function VisitedView({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (!visited && !active) return null;
  if (!visited) setVisited(true);
  return children;
}
