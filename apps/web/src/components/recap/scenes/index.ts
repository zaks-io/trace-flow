import type { FinishedRecap } from '../types';
import { finale } from './finale';
import { growth } from './growth';
import { agents, crown, delegation, favorites } from './models';
import { clock, hours, marathon, month, streak } from './rhythm';
import type { Scene } from './scene';
import { money, opening, tokens } from './spending';
import { switching } from './switching';
import { projects, tools } from './work';

/** The person's story in order, without the chapters their year has no data for. */
export function buildScenes(recap: FinishedRecap): Scene[] {
  return [
    opening,
    growth,
    tokens,
    money,
    favorites,
    crown,
    switching,
    agents,
    delegation,
    month,
    hours,
    clock,
    streak,
    marathon,
    tools,
    projects,
    finale,
  ].flatMap((scene) => scene(recap) ?? []);
}
