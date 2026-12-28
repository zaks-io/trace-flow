'use client';

import { useEffect, useRef } from 'react';
import { DotEngine, type Arrival } from './dotEngine';
import type { Layout } from './layouts/dots';
import type { Tone } from './tones';

interface DotFieldProps {
  layout: Layout;
  tone: Tone;
  arrival: Arrival;
  width: number;
  height: number;
  animate: boolean;
}

/** The dots themselves. Decorative: every scene says in words what they show. */
export function DotField({ layout, tone, arrival, width, height, animate }: DotFieldProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<DotEngine | null>(null);
  const size = useRef('');

  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context) throw new Error('This browser cannot draw the recap');
    engine.current = new DotEngine(context);
    size.current = '';
    return () => engine.current?.stop();
  }, []);

  useEffect(() => {
    const next = `${width}x${height}`;
    const resized = size.current !== '' && size.current !== next;
    if (size.current !== next) {
      engine.current?.resize(width, height, Math.min(window.devicePixelRatio, 2));
      size.current = next;
    }
    // Following a window edge with an animation would lag behind it.
    engine.current?.show(layout, tone, arrival, { animate, snap: resized });
  }, [layout, tone, arrival, width, height, animate]);

  return <canvas ref={canvas} aria-hidden className="absolute inset-0 size-full" />;
}
