import { LikeC4 } from 'likec4';
import { dynamicViewFlow } from 'likec4/core/types';
import { expect, it } from 'vitest';
import { projectDir } from '../generate/hand-written';

interface Element {
  id: string;
  kind: string;
}

interface Relationship {
  source: { id: string };
  target: { id: string };
}

interface Step extends Relationship {
  source: Element;
  target: Element;
}

type Backing = 'forward' | 'response' | 'self' | 'person' | 'lineage';

function matchesElement(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

function matchesDirection(source: Element, target: Element) {
  return (edge: Relationship) =>
    matchesElement(source.id, edge.source.id) && matchesElement(target.id, edge.target.id);
}

function scenarioStepBackings(
  steps: readonly Step[],
  relationships: readonly Relationship[],
  isLineage = false,
): Array<Backing | null> {
  const backed: Step[] = [];

  function backingFor({ source, target }: Step): Backing | null {
    if (relationships.some(matchesDirection(source, target))) return 'forward';
    const reversed = matchesDirection(target, source);
    if (backed.some(reversed) || relationships.some(reversed)) return 'response';
    if (source.id === target.id) return 'self';
    if (source.kind === 'person' || target.kind === 'person') return 'person';
    return isLineage ? 'lineage' : null;
  }

  return steps.map((step) => {
    const backing = backingFor(step);
    if (backing) backed.push(step);
    return backing;
  });
}

const ingress = { id: 'system.ingress', kind: 'component' };
const upload = { id: 'system.ingress.upload', kind: 'route' };
const health = { id: 'system.ingress.health', kind: 'route' };
const worker = { id: 'system.worker', kind: 'worker' };
const processor = { id: 'system.worker.processor', kind: 'component' };
const person = { id: 'person', kind: 'person' };

function step(source: Element, target: Element): Step {
  return { source, target };
}

it('matches forward relationships at different levels of nesting on either endpoint', () => {
  expect(scenarioStepBackings([step(ingress, processor)], [step(upload, worker)])).toEqual([
    'forward',
  ]);
  expect(scenarioStepBackings([step(upload, worker)], [step(ingress, processor)])).toEqual([
    'forward',
  ]);
});

it('matches a response to a model relationship with nested endpoints', () => {
  expect(scenarioStepBackings([step(worker, ingress)], [step(upload, processor)])).toEqual([
    'response',
  ]);
});

it('matches a response to an earlier backed step in the same view', () => {
  const call = step(ingress, worker);
  const response = step(processor, upload);
  const relationships = [step(health, worker)];
  expect(scenarioStepBackings([call, response], relationships)).toEqual(['forward', 'response']);
  expect(scenarioStepBackings([response, call], relationships)).toEqual([null, 'forward']);
  expect(scenarioStepBackings([response], relationships)).toEqual([null]);
});

it('allows self-steps, people on either endpoint, and steps in lineage views', () => {
  const steps = [
    step(person, person),
    step(person, ingress),
    step(worker, person),
    step(upload, worker),
  ];
  expect(scenarioStepBackings(steps, [], true)).toEqual(['self', 'person', 'person', 'lineage']);
});

it('prefers model relationships over the other rules', () => {
  const call = step(person, worker);
  const response = step(worker, person);
  expect(scenarioStepBackings([call, response], [call, response], true)).toEqual([
    'forward',
    'forward',
  ]);
  expect(scenarioStepBackings([call, response], [call], true)).toEqual(['forward', 'response']);
});

it('rejects unrelated steps and does not use them to back later responses', () => {
  const similarId = { id: 'system.ingress2', kind: 'component' };
  expect(
    scenarioStepBackings(
      [step(health, worker), step(worker, health), step(similarId, worker)],
      [step(upload, worker)],
    ),
  ).toEqual([null, null, null]);
});

it('backs every scenario step with the model', async () => {
  const likec4 = await LikeC4.fromWorkspace(projectDir, { throwIfInvalid: true, logger: false });
  const model = await likec4.computedModel();
  // Imports and references record code structure, not calls. One container-level imports edge
  // would otherwise back every step between the two containers' components.
  const relationships = [...model.relationships()].filter(
    ({ kind }) => kind !== 'imports' && kind !== 'references',
  );
  const unbacked: string[] = [];
  let stepCount = 0;

  for (const view of model.views()) {
    if (!view.isDynamicView()) continue;
    const flow = dynamicViewFlow(view.$view);
    const steps = flow.paths
      .filter((path) => flow.isStep(path))
      .map((path) => {
        const edge = view.edge(path);
        return {
          source: model.element(edge.source.id),
          target: model.element(edge.target.id),
          label: edge.label,
        };
      });

    stepCount += steps.length;
    const backings = scenarioStepBackings(steps, relationships, view.isTagged('lineage'));
    for (const [index, { source, target, label }] of steps.entries()) {
      if (backings[index] === null) {
        unbacked.push(
          `${view.id} step ${index + 1}: ${source.id} -> ${target.id} ${JSON.stringify(label)}`,
        );
      }
    }
  }

  expect(stepCount).toBeGreaterThan(0);
  expect(unbacked.length, `Unbacked scenario steps:\n${unbacked.join('\n')}`).toBe(0);
}, 60_000);
