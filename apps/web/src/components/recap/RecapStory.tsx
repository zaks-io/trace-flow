'use client';

import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { DotField } from './DotField';
import { frameOf } from './frames';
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
  const [requested, setIndex] = useState(0);
  // Deleting an API key in another tab can take a scene away while the story is open.
  const index = Math.min(requested, scenes.length - 1);
  const nextRef = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const animate = !useReducedMotion();
  const scene = scenes[index];
  const { stageRef, textRef, plotRef, space } = useStage(scene.id);
  const frame = frameOf(scene.frame);
  const tone = TONES[scene.tone];
  const layout = useMemo(() => space && scene.layout(space), [scene, space]);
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
          className={`relative flex min-h-full flex-col px-6 pb-2 pt-16 sm:px-12 lg:px-16 lg:pt-20 ${frame.stage}`}
        >
          {space && layout && (
            <DotField
              layout={layout}
              tone={tone}
              arrival={scene.arrival ?? 'glide'}
              width={space.stage.width}
              height={space.stage.height}
              animate={animate}
            />
          )}
          <div ref={textRef} aria-live="polite" className={`relative ${frame.text}`}>
            <SceneText
              key={scene.id}
              scene={scene}
              className={frame.words ?? ''}
              animate={animate}
            />
          </div>
          <div ref={plotRef} onClick={index === last ? undefined : next} className={frame.plot} />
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
