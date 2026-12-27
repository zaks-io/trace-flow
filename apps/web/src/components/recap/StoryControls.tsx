import type { Ref } from 'react';

const BUTTON =
  'min-h-11 rounded-full px-6 text-base font-semibold transition-opacity motion-reduce:transition-none focus-visible:outline-offset-3! focus-visible:outline-[var(--recap-text)]! disabled:opacity-35';

interface StoryControlsProps {
  index: number;
  count: number;
  nextRef: Ref<HTMLButtonElement>;
  onBack: () => void;
  onNext: () => void;
}

export function StoryControls({ index, count, nextRef, onBack, onNext }: StoryControlsProps) {
  const last = index === count - 1;
  return (
    <div className="relative flex items-center gap-3 px-6 pb-5 pt-3 sm:px-12 lg:px-16">
      <button
        type="button"
        onClick={onBack}
        disabled={index === 0}
        className={`${BUTTON} -ml-6 hover:opacity-70`}
      >
        Back
      </button>
      <div className="flex flex-1 items-center gap-1" aria-hidden>
        {Array.from({ length: count }, (_, step) => (
          <span
            key={step}
            className={`h-1 flex-1 rounded-full bg-current transition-opacity duration-500 motion-reduce:transition-none ${step <= index ? 'opacity-90' : 'opacity-20'}`}
          />
        ))}
      </div>
      <span className="sr-only">
        {index + 1} of {count}
      </span>
      <button
        ref={nextRef}
        type="button"
        onClick={onNext}
        className={`${BUTTON} bg-[var(--recap-text)] text-[var(--recap-background)] hover:opacity-85`}
      >
        {index === 0 ? 'Start' : last ? 'Done' : 'Next'}
      </button>
    </div>
  );
}
