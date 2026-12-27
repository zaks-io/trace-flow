import { CountUp } from './CountUp';
import type { Scene } from './scenes/scene';

/** What the scene says. Replaced whole on every step, so it is announced once. */
export function SceneText({ scene, animate }: { scene: Scene; animate: boolean }) {
  const { headline, body, figures } = scene;
  return (
    <div
      key={scene.id}
      className={animate ? 'animate-in fade-in duration-500 fill-mode-both delay-150' : undefined}
    >
      <h2 className="text-balance font-bold leading-[1.02] tracking-[-0.035em]">
        {typeof headline === 'string' ? (
          <span className="text-[clamp(2.25rem,min(5.2vw,9svh),4.75rem)]">{headline}</span>
        ) : (
          <>
            <span className="block text-[clamp(2.75rem,min(6.6vw,11.5svh),6rem)]">
              <CountUp value={headline.value} format={headline.format} animate={animate} />
            </span>
            {headline.unit && (
              <span className="mt-1 block text-[clamp(1.375rem,2.6vw,2.25rem)] tracking-[-0.02em]">
                {headline.unit}
              </span>
            )}
          </>
        )}
      </h2>
      <div className="mt-5 max-w-[34rem] space-y-3 text-pretty text-[clamp(1rem,min(2.5svh,2.9vw),1.125rem)] leading-relaxed text-[var(--recap-muted)] lg:mt-7">
        {body.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {figures && (
        <dl className="mt-7 grid max-w-[34rem] grid-cols-2 gap-x-6 gap-y-4 lg:mt-9 lg:grid-cols-3">
          {figures.map(({ label, value }) => (
            <div key={label}>
              <dt className="text-sm text-[var(--recap-muted)]">{label}</dt>
              <dd className="text-lg font-semibold tracking-tight sm:text-xl">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
