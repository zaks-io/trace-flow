import type { CSSProperties } from 'react';
import { CountUp } from './CountUp';
import type { Scene } from './scenes/scene';

const SENTENCE = 'text-[clamp(2.25rem,min(5.2vw,9svh),4.75rem)] sideways:text-[1.875rem]';
const NUMBER = 'block text-[clamp(2.75rem,min(6.6vw,11.5svh),6rem)]';
/** As wide as the screen allows, without pushing the drawing off a short one. */
const POSTER =
  'block whitespace-nowrap text-[min(calc((100vw-3rem)/(var(--characters)*0.56)),28svh)] sm:text-[min(calc((100vw-8rem)/(var(--characters)*0.56)),28svh,calc(45svh-9.5rem))] tracking-[-0.055em]';
/** Next to a drawing instead of above it, a poster is an ordinary number again. */
const POSTER_IN_COLUMN = 'sideways:text-[2.75rem] sideways:tracking-[-0.035em]';

/** Length in digits, since points, spaces and the narrow letters take up about half of one. */
const inDigits = (text: string) =>
  [...text].reduce((sum, character) => sum + (/[.,\sil]/.test(character) ? 0.55 : 1), 0);

const BODY = {
  column: 'max-w-[34rem] space-y-3',
  wide: 'space-y-1',
  /** Under a number as wide as the screen, the sentences stand side by side. */
  columns: 'space-y-2 lg:flex lg:gap-16 lg:space-y-0 lg:[&_p]:flex-1',
};

interface SceneTextProps {
  scene: Scene;
  /** Arranges the headline and the rest within the scene's frame. */
  className: string;
  animate: boolean;
}

/** What the scene says. Replaced whole on every step, so it is announced once. */
export function SceneText({ scene, className, animate }: SceneTextProps) {
  const { headline, body, figures, poster } = scene;
  return (
    <div
      className={`${className} ${animate ? 'animate-in fade-in duration-700 fill-mode-both delay-300' : ''}`}
    >
      <h2
        className={`text-balance font-bold leading-[1.02] tracking-[-0.035em] ${poster ? 'col-span-full' : ''}`}
      >
        {typeof headline === 'string' ? (
          <span className={SENTENCE}>{headline}</span>
        ) : (
          <>
            <span
              className={poster ? `${POSTER} ${className && POSTER_IN_COLUMN}` : NUMBER}
              style={{ '--characters': inDigits(headline.format(headline.value)) } as CSSProperties}
            >
              <CountUp value={headline.value} format={headline.format} animate={animate} />
            </span>
            {headline.unit && (
              <span
                className={`block text-[clamp(1.375rem,2.6vw,2.25rem)] tracking-[-0.02em] ${poster ? 'mt-2 lg:mt-5' : 'mt-1'}`}
              >
                {headline.unit}
              </span>
            )}
          </>
        )}
      </h2>
      <div className={poster ? 'col-span-full' : ''}>
        <div
          className={`mt-5 text-pretty text-[clamp(1rem,min(2.5svh,2.9vw),1.125rem)] leading-relaxed text-[var(--recap-muted)] sideways:mt-3 sideways:text-[0.9375rem] sideways:leading-snug ${BODY[poster && className ? 'columns' : poster ? 'wide' : 'column']}`}
        >
          {body.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
        {figures && (
          <dl className="mt-7 grid max-w-[34rem] grid-cols-2 gap-x-6 gap-y-4 sideways:mt-4 sideways:grid-cols-3 sideways:gap-y-2 lg:mt-9 lg:grid-cols-3">
            {figures.map(({ label, value }) => (
              <div key={label}>
                <dt className="text-sm sideways:text-xs text-[var(--recap-muted)]">{label}</dt>
                <dd className="text-lg font-semibold tracking-tight sm:text-xl sideways:whitespace-nowrap sideways:text-[0.9375rem]">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
}
