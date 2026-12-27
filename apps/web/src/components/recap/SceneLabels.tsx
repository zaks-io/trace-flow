import type { Label } from './layouts/dots';

const SIZES = {
  normal: 'text-xs sm:text-sm',
  large: 'text-base sm:text-xl',
  huge: 'text-2xl tracking-tight sm:text-[2.75rem]',
};

/** Names next to the dots they belong to. The dots land first, then the names appear. */
export function SceneLabels({ labels, animate }: { labels: Label[]; animate: boolean }) {
  return (
    <div
      className={`pointer-events-none absolute inset-0 ${animate ? 'animate-in fade-in duration-700 fill-mode-both delay-[1700ms]' : ''}`}
    >
      {labels.map((label) => (
        <div
          key={`${label.text}-${label.x}-${label.y}`}
          className={`absolute whitespace-nowrap leading-tight ${SIZES[label.size ?? 'normal']} ${label.light ? 'text-[#fbfaf6]' : ''} ${
            label.align === 'center'
              ? '-translate-x-1/2 -translate-y-1/2 text-center'
              : label.align === 'end'
                ? '-translate-x-full -translate-y-1/2 text-right'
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
              className={`${label.light ? 'opacity-80' : 'text-[var(--recap-muted)]'} ${label.align === 'center' || label.stacked ? 'block' : 'ml-2'}`}
            >
              {label.detail}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
