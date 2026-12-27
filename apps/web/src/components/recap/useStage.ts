import { useLayoutEffect, useRef, useState } from 'react';
import type { Box } from './layouts/dots';

interface Stage {
  width: number;
  height: number;
  /** The part of the stage left for the dots once the words have taken theirs. */
  plot: Box;
}

/** Measures the stage and the space the text leaves free on it. */
export function useStage() {
  const stageRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Stage | null>(null);

  useLayoutEffect(() => {
    const [outer, inner] = [stageRef.current!, plotRef.current!];
    const measure = () => {
      const next = {
        width: outer.offsetWidth,
        height: outer.offsetHeight,
        plot: {
          x: inner.offsetLeft,
          y: inner.offsetTop,
          width: inner.offsetWidth,
          height: inner.offsetHeight,
        },
      };
      setStage((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  return { stageRef, plotRef, stage };
}
