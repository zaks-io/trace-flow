import type { Box, Layout } from '../layouts/dots';
import type { ToneName } from '../tones';

/** A headline is a sentence, or a number that counts up followed by what it counts. */
export type Headline = string | { value: number; format: (value: number) => string; unit?: string };

export interface Scene {
  id: string;
  tone: ToneName;
  headline: Headline;
  body: string[];
  /** Closing figures, on the last scene. */
  figures?: { label: string; value: string }[];
  layout: (box: Box) => Layout;
}

/** Drops the lines a person's year has nothing to say about. */
export function lines(...items: (string | false | null | undefined)[]): string[] {
  return items.filter((item): item is string => Boolean(item));
}
