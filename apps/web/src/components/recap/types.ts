import type { FunctionReturnType } from 'convex/server';
import type { api } from '@trace-flow/convex/_generated/api';

type Recap = NonNullable<FunctionReturnType<typeof api.recap.get>>;

export type RecapStats = NonNullable<Recap['stats']>;

/** A finished recap, as the story tells it. */
export interface FinishedRecap {
  year: number;
  timeZone: string;
  stats: RecapStats;
}
