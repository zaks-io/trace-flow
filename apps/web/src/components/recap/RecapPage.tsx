'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useMutation, useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { Button } from '@/components/ui/button';
import { RecapNotice } from './RecapNotice';
import { RecapStory } from './RecapStory';
import type { FinishedRecap } from './types';
import { useEnsureRecap, type Outcome } from './useEnsureRecap';

export function RecapPage() {
  const router = useRouter();
  const recap = useQuery(api.recap.get);
  const markSeen = useMutation(api.recap.markSeen);
  const { outcome, retry } = useEnsureRecap();
  const ready = recap?.status === 'ready';

  useEffect(() => {
    if (ready) void markSeen();
  }, [ready, markSeen]);

  const finished = useMemo((): FinishedRecap | null => {
    if (!recap?.stats) return null;
    return { year: recap.year, timeZone: recap.timeZone, stats: recap.stats };
  }, [recap]);

  if (finished) return <RecapStory recap={finished} onClose={() => router.push('/app')} />;

  if (outcome === 'closed' && recap?.status === 'empty') {
    return (
      <RecapNotice title={`There was nothing in your ${recap.year}`}>
        <p>A recap needs agent sessions or API requests from that year.</p>
        <DashboardLink />
      </RecapNotice>
    );
  }
  if (outcome === 'closed') {
    return (
      <RecapNotice title="It is too late to make this recap">
        <p>
          Recaps could be made until January 2, while the whole year was still stored. Yours was not
          finished by then.
        </p>
        <DashboardLink />
      </RecapNotice>
    );
  }
  if (recap?.status === 'failed') {
    return (
      <RecapNotice title={`Your ${recap.year} recap did not finish`}>
        <p>
          Trace Flow could not read all of your year. Your data is safe, and trying again usually
          works.
        </p>
        <RetryButton label="Try again" retry={retry} />
      </RecapNotice>
    );
  }
  if (recap?.status === 'empty') {
    return (
      <RecapNotice title={`There is nothing in your ${recap.year} yet`}>
        <p>
          A recap needs agent sessions or API requests from this year. Once your agents have synced,
          check again.
        </p>
        <RetryButton label="Check again" retry={retry} />
      </RecapNotice>
    );
  }
  if (recap === null && (outcome === 'unavailable' || outcome === 'error')) {
    return (
      <RecapNotice title="There is no recap for this account">
        <p>
          {outcome === 'error'
            ? 'Trace Flow could not start one. Reload the page to try again.'
            : 'Join or create an organization to get one.'}
        </p>
        <DashboardLink />
      </RecapNotice>
    );
  }
  return (
    <RecapNotice busy title="Reading your year">
      <p>
        This happens once and takes under a minute. You can leave, and it will be on your dashboard
        when it is done.
      </p>
    </RecapNotice>
  );
}

function DashboardLink() {
  return (
    <Button asChild variant="outline">
      <Link href="/app">Go to the dashboard</Link>
    </Button>
  );
}

function RetryButton({ label, retry }: { label: string; retry: () => Promise<Outcome> }) {
  const [answer, setAnswer] = useState<string>();
  const ask = async () => {
    const outcome = await retry();
    // A new build replaces this notice, so still being here means it was too soon.
    setAnswer(
      outcome === 'error'
        ? 'That did not go through. Try again.'
        : 'That was checked recently. Try again later.',
    );
  };
  return (
    <div className="flex items-center gap-4">
      <Button onClick={() => void ask()}>{label}</Button>
      {answer && <span className="text-sm">{answer}</span>}
    </div>
  );
}
