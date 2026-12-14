import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

export function AnalyticsSkeleton({
  label,
  variant = 'rows',
  className,
}: {
  label: string;
  variant?: 'chart' | 'rows' | 'value';
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-label={`Loading ${label}`}
      className={cn('motion-safe:animate-pulse', className)}
    >
      {variant === 'chart' ? (
        <div
          aria-hidden
          className="flex h-full items-end gap-[4%] border-b border-border/60 px-[3%]"
        >
          {[34, 54, 42, 68, 58, 76, 49].map((height) => (
            <Skeleton
              key={height}
              className="flex-1 animate-none rounded-b-none"
              style={{ height: height + '%' }}
            />
          ))}
        </div>
      ) : variant === 'value' ? (
        <Skeleton className="h-full w-full animate-none" />
      ) : (
        <div aria-hidden className="space-y-5 py-3">
          {['w-2/3', 'w-1/2', 'w-1/3'].map((width) => (
            <div key={width} className="space-y-2">
              <div className="flex justify-between">
                <Skeleton className={cn('h-3 animate-none', width)} />
                <Skeleton className="h-3 w-1/6 animate-none" />
              </div>
              <Skeleton className="h-1.5 w-full animate-none" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
