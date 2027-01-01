import type { ProviderId } from './modelMaker';
import { providerIconPaths } from './providerIconPaths';

export function ProviderIcon({
  maker,
  size = 'md',
}: {
  maker: ProviderId | null;
  size?: 'sm' | 'md';
}) {
  if (!maker) return null;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size === 'sm' ? 12 : 14}
      height={size === 'sm' ? 12 : 14}
      fill="currentColor"
      fillRule="evenodd"
      className={size === 'sm' ? 'size-3 shrink-0' : 'size-3.5 shrink-0'}
    >
      {providerIconPaths[maker].map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}
