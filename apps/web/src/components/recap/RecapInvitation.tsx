'use client';

import Link from 'next/link';
import { X } from 'lucide-react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';

/** Points at a finished recap until the person opens it or waves it away. */
export function RecapInvitation() {
  const recap = useQuery(api.recap.status);
  const markSeen = useMutation(api.recap.markSeen);
  if (recap?.status !== 'ready' || recap.seen) return null;
  return (
    <section
      aria-label={`${recap.year} recap`}
      className="relative mb-6 flex flex-col items-start gap-4 rounded-xl bg-primary px-6 py-5 text-primary-foreground sm:flex-row sm:items-center sm:py-4 sm:pr-16"
    >
      <div className="min-w-0 flex-1 pr-8 sm:pr-0 lg:flex lg:items-baseline lg:gap-3">
        <p className="text-lg font-bold tracking-tight">Your {recap.year} is ready to watch</p>
        <p className="text-sm">What you spent, what you ran and when you were at it.</p>
      </div>
      <Link
        href="/app/recap"
        className="shrink-0 rounded-full bg-primary-foreground px-5 py-2.5 text-sm font-semibold text-foreground transition-opacity hover:opacity-85 focus-visible:outline-primary-foreground!"
      >
        See your year
      </Link>
      <button
        type="button"
        onClick={() => void markSeen()}
        className="absolute right-3 top-3 flex size-10 items-center justify-center rounded-full hover:opacity-70 focus-visible:outline-primary-foreground!"
      >
        <X className="size-4" aria-hidden />
        <span className="sr-only">Dismiss</span>
      </button>
    </section>
  );
}
