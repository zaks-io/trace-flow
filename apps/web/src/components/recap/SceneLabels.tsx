import type { Label } from './layouts/dots';

/** Names next to the dots they belong to. The dots land first, then the names appear. */
export function SceneLabels({ labels, animate }: { labels: Label[]; animate: boolean }) {
  return (
    <div
      className={`pointer-events-none absolute inset-0 ${animate ? 'animate-in fade-in duration-500 fill-mode-both delay-[900ms]' : ''}`}
    >
      {labels.map((label) => (
        <div
          key={`${label.text}-${label.x}-${label.y}`}
          className={`absolute whitespace-nowrap text-xs leading-tight sm:text-sm ${
            label.align === 'center'
              ? '-translate-x-1/2 -translate-y-1/2 text-center'
              : '-translate-y-1/2'
          }`}
          style={{ left: label.x, top: label.y, maxWidth: label.width }}
        >
          <span
            className={`font-semibold ${label.width ? 'block overflow-hidden text-ellipsis' : ''}`}
          >
            {label.text}
          </span>
          {label.detail && (
            <span
              className={`text-[var(--recap-muted)] ${label.align === 'center' || label.stacked ? 'block' : 'ml-2'}`}
            >
              {label.detail}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
