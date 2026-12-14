'use client';

import { Activity, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { AgentAnalytics } from '@/components/agents/AgentAnalytics';
import { agentsHref, readAgentFilters } from '@/components/agents/useAgentFilters';
import { UsageNavigation } from '@/components/usage/UsageNavigation';
import Usage from '@/components/usage/Usage';

export default function DashboardPage() {
  const params = useSearchParams();
  const api = params.get('view') === 'api';
  return (
    <>
      <UsageNavigation agentsLink={api ? undefined : agentsHref(readAgentFilters(params, true))} />
      <DashboardView active={!api}>
        <AgentAnalytics overview />
      </DashboardView>
      <DashboardView active={api}>
        <Usage />
      </DashboardView>
    </>
  );
}

// Wait for the first visit, then preserve local controls and pause effects when switching tabs.
function DashboardView({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (!visited && !active) return null;
  if (!visited) setVisited(true);
  return <Activity mode={active ? 'visible' : 'hidden'}>{children}</Activity>;
}
