import { expect, it } from 'vitest';
import {
  checkRuntimeDestinations,
  modelRuntimeEdges,
  wranglerRuntimeEdges,
} from './runtime-relationships';

const worker = { id: 'system.ingress', kind: 'worker', title: 'Ingress' };
const queue = { id: 'system.queue', kind: 'queue', title: 'Pending' };
const deploy = [
  { element: worker, title: 'ingress-dev' },
  { element: queue, title: 'pending-dev' },
];
const configs = [
  {
    directory: 'apps/ingress',
    name: 'ingress-dev',
    section: { queues: { producers: [{ queue: 'pending-dev' }] } },
  },
];

it('distinguishes an enqueue from a delivery to a Worker', () => {
  expect(modelRuntimeEdges(deploy, [{ source: worker, target: queue, kind: 'async' }])).toEqual(
    wranglerRuntimeEdges(configs),
  );
  expect(modelRuntimeEdges(deploy, [{ source: queue, target: worker, kind: 'async' }])).toEqual([
    'consume: pending-dev -> ingress-dev',
  ]);
});
it('rejects a preview publisher using a production queue despite a different Worker name', () => {
  const preview = [{ ...configs[0]!, name: 'ingress-preview' }];
  expect(() => checkRuntimeDestinations({ production: configs, preview })).toThrow(
    'queue:pending-dev shared',
  );
});
