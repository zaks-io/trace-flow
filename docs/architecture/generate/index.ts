import { convex } from './convex';
import { generateFamily } from './family';
import { handWrittenModel } from './hand-written';
import { imports } from './imports';
import { tinybird } from './tinybird';
import { workerBindings } from './worker-bindings';

export async function generateFiles(): Promise<Map<string, string>> {
  const model = await handWrittenModel();
  return new Map(
    [imports, tinybird, convex, workerBindings].map((family) => [
      `${family.name}.c4`,
      generateFamily(family, model),
    ]),
  );
}
