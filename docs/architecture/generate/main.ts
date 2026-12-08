import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generatedDir } from './hand-written';
import { generateFiles } from './index';

const files = await generateFiles();
mkdirSync(generatedDir, { recursive: true });
for (const [name, contents] of files) {
  writeFileSync(join(generatedDir, name), contents);
}
for (const name of readdirSync(generatedDir)) {
  if (!files.has(name)) rmSync(join(generatedDir, name), { recursive: true });
}
