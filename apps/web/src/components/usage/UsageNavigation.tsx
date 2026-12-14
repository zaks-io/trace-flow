import { useSearchParams } from 'next/navigation';
import { ArrowUpRight } from 'lucide-react';
import Link from 'next/link';
import { PageToolbar } from '@/components/shared/PageToolbar';
import { cn } from '@/lib/utils';

export function UsageNavigation({ agentsLink }: { agentsLink?: string }) {
  const api = !agentsLink;
  const params = new URLSearchParams(useSearchParams());
  params.delete('view');
  const agentUrl = params.size ? '/app?' + params : '/app';
  params.set('view', 'api');
  return (
    <PageToolbar className="mb-4 flex-wrap gap-2 border-b border-border sm:gap-3">
      <nav aria-label="Dashboard" className="flex gap-3 sm:gap-5">
        {[
          { label: 'Agent usage', href: agentUrl, active: !api },
          { label: 'API usage', href: '/app?' + params, active: api },
        ].map(({ label, href, active }) => (
          <Link
            key={label}
            prefetch={false}
            onNavigate={(event) => {
              event.preventDefault();
              if (!active) window.history.pushState(null, '', href);
            }}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'border-b-2 py-3 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-ring',
              active
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {label}
          </Link>
        ))}
      </nav>
      {agentsLink && (
        <Link
          href={agentsLink}
          className="ml-auto inline-flex items-center gap-1 rounded-md text-xs font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
        >
          <span className="hidden sm:inline">Open in </span>Agents{' '}
          <ArrowUpRight aria-hidden className="size-4" />
        </Link>
      )}
    </PageToolbar>
  );
}
