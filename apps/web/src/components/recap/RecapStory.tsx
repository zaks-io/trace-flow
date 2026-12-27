'use client';

import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { DotField } from './DotField';
import { SceneLabels } from './SceneLabels';
import { SceneText } from './SceneText';
import { StoryControls } from './StoryControls';
import { buildScenes } from './scenes';
import { TONES } from './tones';
import type { FinishedRecap } from './types';
import { useStage } from './useStage';

/** The recap itself: one field of dots that rearranges as the person steps through their year. */
export function RecapStory({ recap, onClose }: { recap: FinishedRecap; onClose: () => void }) {
  return (
    <DialogPrimitive.Root open onOpenChange={onClose}>
      <DialogPrimitive.Portal>
        <Stage recap={recap} onClose={onClose} />
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function Stage({ recap, onClose }: { recap: FinishedRecap; onClose: () => void }) {
  const scenes = useMemo(() => buildScenes(recap), [recap]);
  const [index, setIndex] = useState(0);
  const { stageRef, plotRef, stage } = useStage();
  const nextRef = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const animate = !useReducedMotion();
  const scene = scenes[index];
  const tone = TONES[scene.tone];
  const layout = useMemo(() => stage && scene.layout(stage.plot), [scene, stage]);
  const last = scenes.length - 1;

  const go = (to: number) => {
    const next = Math.min(Math.max(to, 0), last);
    setIndex(next);
    scroller.current?.scrollTo({ top: 0 });
    // Back turns itself off on the first scene, which would drop focus out of the dialog.
    if (next === 0) nextRef.current?.focus();
  };
  const next = () => (index === last ? onClose() : go(index + 1));

  const onKeyDown = (event: KeyboardEvent) => {
    const target = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key];
    if (target === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    go(target);
  };

  return (
    <DialogPrimitive.Content
      aria-describedby={undefined}
      onKeyDown={onKeyDown}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        nextRef.current?.focus();
      }}
      className="fixed inset-0 z-50 flex flex-col bg-[var(--recap-background)] text-[var(--recap-text)] outline-none transition-colors duration-700 motion-reduce:transition-none"
      style={
        {
          '--recap-background': tone.background,
          '--recap-text': tone.text,
          '--recap-muted': tone.mutedText,
        } as CSSProperties
      }
    >
      <DialogPrimitive.Title className="sr-only">Your {recap.year} recap</DialogPrimitive.Title>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden [container-type:size]"
      >
        <div
          ref={stageRef}
          className="relative flex min-h-full flex-col px-6 pb-2 pt-16 sm:px-12 beside:flex-row beside:items-stretch beside:gap-12 lg:px-16 lg:pt-20"
        >
          {stage && layout && (
            <DotField
              layout={layout}
              tone={tone}
              width={stage.width}
              height={stage.height}
              animate={animate}
            />
          )}
          <div
            aria-live="polite"
            className="relative beside:flex beside:w-[43%] beside:shrink-0 beside:flex-col beside:justify-center lg:pb-12"
          >
            <SceneText key={scene.id} scene={scene} animate={animate} />
          </div>
          <div
            ref={plotRef}
            onClick={index === last ? undefined : next}
            className="mt-6 min-h-72 flex-1 beside:mt-0 beside:max-h-[calc(100cqh-4.5rem)] beside:min-h-60 lg:max-h-none lg:min-h-96"
          />
          {layout && (
            <SceneLabels key={`${scene.id}-labels`} labels={layout.labels} animate={animate} />
          )}
        </div>
      </div>
      <StoryControls
        index={index}
        count={scenes.length}
        nextRef={nextRef}
        onBack={() => go(index - 1)}
        onNext={next}
      />
      <DialogPrimitive.Close className="absolute right-4 top-4 flex size-11 items-center justify-center rounded-full transition-opacity hover:opacity-70 focus-visible:outline-[var(--recap-text)]!">
        <X className="size-6" aria-hidden />
        <span className="sr-only">Close recap</span>
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  );
}
