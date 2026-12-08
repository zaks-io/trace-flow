import { LikeC4 } from 'likec4';
import { expect, it } from 'vitest';
import { generateFamily, type Family } from '../generate/family';

const family: Family = {
  name: 'fixture',
  inputs: 'Fixture source',
  derive: () => ({
    relationships: [],
    choices: [
      {
        sources: ['app.first', 'app.second'],
        target: 'store',
        kind: null,
        context: 'src/index.ts:8: shared binding STORAGE',
      },
    ],
  }),
  includes: () => true,
};

async function model(edges: string) {
  const likec4 = await LikeC4.fromSource(
    `specification {
      element container
      element component
    }
    model {
      app = container {
        first = component
        second = component
      }
      store = container
      ${edges}
    }`,
    { throwIfInvalid: true, logger: false },
  );
  return likec4.computedModel();
}

it('preserves a hand-written edge that covers a choice without generating another', async () => {
  const written = await model("app.second -> store 'copies objects'");
  expect(generateFamily(family, written)).toContain('\nmodel {}\n');
});

it('reports an uncovered choice with its source context and eligible edges', async () => {
  const written = await model('');
  expect(() => generateFamily(family, written)).toThrow(
    'src/index.ts:8: shared binding STORAGE needs one of: app.first -> store, app.second -> store',
  );
});

it('rejects duplicate hand-written edges that cover a choice', async () => {
  const written = await model("app.first -> store 'reads'\napp.first -> store 'writes'");
  expect(() => generateFamily(family, written)).toThrow(
    'duplicate hand-written relationship app.first -> store',
  );
});
