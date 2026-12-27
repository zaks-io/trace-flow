import type { Arrival } from '../dotEngine';
import type { FrameName } from '../frames';
import type { Layout, Space } from '../layouts/dots';
import type { ToneName } from '../tones';

/** A headline is a sentence, or a number that counts up followed by what it counts. */
export type Headline = string | { value: number; format: (value: number) => string; unit?: string };

export interface Scene {
  id: string;
  tone: ToneName;
  /** How the words and the drawing share the screen. */
  frame: FrameName;
  /** Sets the number as wide as the screen. */
  poster?: boolean;
  arrival?: Arrival;
  headline: Headline;
  body: string[];
  /** Closing figures, on the last scene. */
  figures?: { label: string; value: string }[];
  layout: (space: Space) => Layout;
}

/** Drops the lines a person's year has nothing to say about. */
export function lines(...items: (string | false | null | undefined)[]): string[] {
  return items.filter((item): item is string => Boolean(item));
}
