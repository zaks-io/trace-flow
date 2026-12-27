import type { ReactNode } from 'react';

/** The recap page when there is no story to show yet. */
export function RecapNotice({
  title,
  children,
  busy = false,
}: {
  title: string;
  children?: ReactNode;
  busy?: boolean;
}) {
  return (
    <section
      role="status"
      aria-busy={busy}
      className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center gap-4 py-16"
    >
      {busy && (
        <div className="flex gap-1.5" aria-hidden>
          {Array.from({ length: 12 }, (_, month) => (
            <span
              key={month}
              className="size-3 animate-pulse rounded-full bg-primary motion-reduce:animate-none"
              style={{ animationDelay: `${month * 120}ms` }}
            />
          ))}
        </div>
      )}
      <h1 className="text-balance text-3xl font-bold tracking-tight">{title}</h1>
      <div className="space-y-4 text-pretty text-muted-foreground">{children}</div>
    </section>
  );
}
