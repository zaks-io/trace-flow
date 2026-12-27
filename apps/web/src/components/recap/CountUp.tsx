'use client';

import { useEffect, useRef } from 'react';

const DURATION_MS = 1100;

/** Counts to a number once. Screen readers and reduced motion get the final value straight away. */
export function CountUp({
  value,
  format,
  animate,
}: {
  value: number;
  format: (value: number) => string;
  animate: boolean;
}) {
  const shown = useRef<HTMLSpanElement>(null);
  const final = format(value);

  useEffect(() => {
    const element = shown.current;
    if (!animate || !element) return;
    let frame = 0;
    const started = performance.now();
    const step = (time: number) => {
      const t = Math.min((time - started) / DURATION_MS, 1);
      element.textContent = t === 1 ? final : format(value * (1 - (1 - t) ** 4));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      element.textContent = final;
    };
  }, [animate, final, format, value]);

  return (
    <>
      <span ref={shown} aria-hidden className="tabular-nums">
        {final}
      </span>
      <span className="sr-only">{final}</span>
    </>
  );
}
