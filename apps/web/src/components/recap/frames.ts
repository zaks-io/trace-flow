/**
 * How a scene shares the screen between its words and its drawing. In portrait the two always
 * stack, and on a phone on its side they always stand next to each other. Only a real window has
 * room for the arrangement the scene asks for.
 */
interface Frame {
  stage: string;
  text: string;
  /** Arranges the headline against the rest of the words. */
  words?: string;
  plot: string;
}

const COLUMN =
  'beside:flex beside:w-[43%] beside:shrink-0 beside:flex-col beside:justify-center lg:pb-12';
const COLUMN_PLOT =
  'min-h-72 flex-1 mt-6 beside:mt-0 beside:max-h-[calc(100cqh-4.5rem)] beside:min-h-60 lg:max-h-none lg:min-h-96';

const SIDEWAYS = 'sideways:flex-row sideways:gap-12';
const SIDEWAYS_TEXT =
  'sideways:flex sideways:w-[43%] sideways:shrink-0 sideways:flex-col sideways:justify-center';
const SIDEWAYS_PLOT = 'sideways:my-0 sideways:max-h-[calc(100cqh-4.5rem)] sideways:min-h-60 flex-1';

/** Headline on one side and the explanation on the other, along one edge of the screen. */
const BAND = 'lg:grid lg:grid-cols-[3fr_2fr] lg:items-end lg:gap-x-16';

const FRAMES = {
  beside: { stage: 'beside:flex-row beside:gap-12', text: COLUMN, plot: COLUMN_PLOT },
  mirror: { stage: 'beside:flex-row-reverse beside:gap-12', text: COLUMN, plot: COLUMN_PLOT },
  /** Words in the top corner, with a drawing that may rise beside them. */
  corner: {
    stage: SIDEWAYS,
    text: `lg:w-[46%] ${SIDEWAYS_TEXT}`,
    plot: `mt-4 min-h-72 lg:min-h-24 ${SIDEWAYS_PLOT}`,
  },
  above: {
    stage: SIDEWAYS,
    text: SIDEWAYS_TEXT,
    words: BAND,
    plot: `mt-6 min-h-80 lg:min-h-52 ${SIDEWAYS_PLOT}`,
  },
  below: {
    stage: 'flex-col-reverse sideways:flex-row-reverse sideways:gap-12',
    text: `pb-3 ${SIDEWAYS_TEXT}`,
    words: BAND,
    plot: `mb-6 min-h-72 lg:min-h-44 ${SIDEWAYS_PLOT}`,
  },
  /** Words in the middle, with the drawing going around them. */
  center: {
    stage: 'items-center justify-center',
    text: 'z-10 w-full max-w-[34rem] sideways:max-w-[26rem] text-center',
    plot: 'absolute inset-0',
  },
  /** Words set over a drawing quiet enough to read through. */
  over: {
    stage: 'items-center justify-center',
    text: 'z-10 w-full text-center [&_p]:mx-auto',
    plot: 'absolute inset-0',
  },
} satisfies Record<string, Frame>;

export type FrameName = keyof typeof FRAMES;

export const frameOf = (name: FrameName): Frame => FRAMES[name];
