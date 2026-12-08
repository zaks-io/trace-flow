import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LikeC4 } from 'likec4';
import config from '../likec4.config.json';

export const projectDir = fileURLToPath(new URL('..', import.meta.url));
export const generatedDir = join(projectDir, 'generated');
export type ComputedModel = Awaited<ReturnType<LikeC4['computedModel']>>;

export async function handWrittenModel(): Promise<ComputedModel> {
  const files = globSync('**/*.c4', {
    cwd: projectDir,
    exclude: [...config.exclude, 'generated/**'],
  });
  const source = files
    .sort()
    .map((path) => readFileSync(join(projectDir, path), 'utf8'))
    .join('\n\n');
  const likec4 = await LikeC4.fromSource(source, { throwIfInvalid: true, logger: false });
  return likec4.computedModel();
}
