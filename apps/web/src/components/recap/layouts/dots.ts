/** The story draws everything with the same dots, so a scene only decides where each one goes. */
export const DOT_COUNT = 600;

export type DotRole = 'strong' | 'soft' | 'faint' | 'text' | number;

/** A dot, unless a scene stretches it into something else. */
export interface Dot {
  x: number;
  y: number;
  radius: number;
  /** Full width and height, for a dot drawn as a bar, a tile or a link. */
  width?: number;
  height?: number;
  corner?: number;
  /** Clockwise, in radians. */
  turn?: number;
  /** Draws only an outline this thick. */
  line?: number;
  /** A tone color, or a slot in the tone's series. */
  role: DotRole;
}

export interface Label {
  x: number;
  y: number;
  text: string;
  detail?: string;
  align: 'start' | 'center' | 'end';
  size?: 'large' | 'huge';
  /** For names on top of a dark shape. */
  light?: boolean;
  /** Puts the detail under the text. Centered labels always do. */
  stacked?: boolean;
  /** Room for the text before it is cut short. */
  width?: number;
}

export interface Layout {
  dots: Dot[];
  labels: Label[];
  /** How far a dot strays from its place once it has arrived. */
  motion?: (index: number, seconds: number) => { x: number; y: number };
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where a scene may draw: the area its words leave free, the words, and everything there is. */
export interface Space {
  plot: Box;
  text: Box;
  stage: Box;
}

const CLEARANCE = 28;
const TOP_MARGIN = 72;

/** The highest a drawing standing on the floor may reach between two points without touching words. */
export function ceiling({ text, stage }: Space, from: number, to: number): number {
  const clear = from > text.x + text.width + CLEARANCE || to < text.x - CLEARANCE;
  return clear ? stage.y + TOP_MARGIN : text.y + text.height + CLEARANCE;
}

/**
 * Splits `count` dots between values in proportion, by largest remainder. Anything above zero gets
 * at least one dot, so something small never reads as nothing.
 */
export function apportion(values: readonly number[], count = DOT_COUNT): number[] {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return values.map(() => 0);
  const present = values.filter((value) => value > 0).length;
  if (present > count) throw new Error(`Cannot show ${present} values with ${count} dots`);

  const spare = count - present;
  const exact = values.map((value) => (value > 0 ? 1 + (value / total) * spare : 0));
  const dots = exact.map(Math.floor);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  let left = count - dots.reduce((sum, value) => sum + value, 0);
  for (const { index } of byRemainder) {
    if (left === 0) break;
    if (values[index] > 0) {
      dots[index] += 1;
      left -= 1;
    }
  }
  return dots;
}

export function center(box: Box) {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** The nth seed of a sunflower head, which fills a disc evenly at any size. */
export function seed(index: number, spacing: number) {
  const distance = spacing * Math.sqrt(index + 0.5);
  const angle = index * GOLDEN_ANGLE;
  return { x: Math.cos(angle) * distance, y: Math.sin(angle) * distance };
}

/** Puts the dots a drawing has no use for under the ones it shows, so they leave from there. */
export function fill(shown: readonly Dot[]): Dot[] {
  if (shown.length > DOT_COUNT) throw new Error(`A drawing used ${shown.length} dots`);
  // The copies go first, so nothing lands on top of a finished drawing.
  const spare = Array.from(
    { length: DOT_COUNT - shown.length },
    (_, index) => shown[index % shown.length],
  );
  return [...spare, ...shown];
}
