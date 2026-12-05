import { openStore } from './adapter';
import type { Shape } from './shapes';
import * as toolkit from './toolkit';

export const shape: Shape = openStore();
export const limit = toolkit.limit;
