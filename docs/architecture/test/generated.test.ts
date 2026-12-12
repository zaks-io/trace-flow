import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { generatedDir } from '../generate/hand-written';
import { generateFiles } from '../generate/index';

it('commits exactly the files produced by the architecture generator', async () => {
  const expected = await generateFiles();
  const hint = 'Run bun run --filter @trace-flow/architecture generate and commit the result.';
  const files = existsSync(generatedDir) ? readdirSync(generatedDir, { withFileTypes: true }) : [];
  expect(files.map((entry) => entry.name).sort(), hint).toEqual([...expected.keys()].sort());
  expect(
    files.every((entry) => entry.isFile()),
    hint,
  ).toBe(true);
  for (const [name, contents] of expected) {
    expect(readFileSync(join(generatedDir, name), 'utf8'), `${name}: ${hint}`).toBe(contents);
  }
}, 60_000);
