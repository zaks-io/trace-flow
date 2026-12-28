import { useLayoutEffect, useRef, useState } from 'react';
import type { Box, Space } from './layouts/dots';

const boxOf = ({ offsetLeft, offsetTop, offsetWidth, offsetHeight }: HTMLElement): Box => ({
  x: offsetLeft,
  y: offsetTop,
  width: offsetWidth,
  height: offsetHeight,
});

/** Measures the stage, the words on it and the space they leave free, again for every scene. */
export function useStage(sceneId: string) {
  const stageRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<Space | null>(null);

  useLayoutEffect(() => {
    const [stage, text, plot] = [stageRef.current!, textRef.current!, plotRef.current!];
    const measure = () => {
      const next = {
        stage: { ...boxOf(stage), x: 0, y: 0 },
        text: boxOf(text),
        plot: boxOf(plot),
      };
      setSpace((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of [stage, text, plot]) observer.observe(element);
    return () => observer.disconnect();
  }, [sceneId]);

  return { stageRef, textRef, plotRef, space };
}
