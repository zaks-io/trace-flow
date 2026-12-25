import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import { Skeleton } from '@/components/ui/skeleton';

export function AgentUsageSkeleton() {
  return (
    <>
      <Skeleton className="h-9 w-44 motion-reduce:animate-none sm:h-10" />
      <Skeleton className="mt-2 h-4 w-2/5 motion-reduce:animate-none sm:hidden" />
      <Skeleton className="mt-2 mb-3 h-4 w-3/5 motion-reduce:animate-none" />
      <AnalyticsSkeleton
        label="usage over time"
        variant="chart"
        className="h-56 pb-6 sm:h-64 xl:h-72"
      />
      <Skeleton className="mx-auto mt-3 mb-1 h-4 w-1/2 motion-reduce:animate-none" />
      <Skeleton className="mx-auto mt-3 mb-1 h-4 w-2/3 motion-reduce:animate-none sm:hidden" />
    </>
  );
}
