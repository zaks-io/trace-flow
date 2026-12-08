import { globSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { repoRoot } from './source-scan';

export function tinybirdDatasources(root = repoRoot): string[] {
  return readdirSync(join(root, 'datasources'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.datasource'))
    .map((entry) => basename(entry.name, '.datasource'));
}

const sqlBlock = /^SQL[ \t]+>[ \t]*\r?\n([\s\S]*?)(?=^\S|(?![\s\S]))/m;
const sqlCommentsAndStrings = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|''|[^'\\])*'/g;
const datasourceReference = /\b(?:FROM|JOIN)\s+(?:`(\w+)`|"(\w+)"|([a-z_]\w*))(?![\w.`"])/gi;

export function pipeDatasources(path: string, text: string, datasources: ReadonlySet<string>) {
  const reads = new Set<string>();
  const writes = new Set<string>();

  for (const node of text.split(/^NODE[ \t]+/m).slice(1)) {
    const sql = sqlBlock.exec(node)?.[1]?.replace(sqlCommentsAndStrings, ' ') ?? '';
    for (const [, backtick, quoted, bare] of sql.matchAll(datasourceReference)) {
      const name = (backtick ?? quoted ?? bare)!;
      if (datasources.has(name)) reads.add(name);
    }

    // Tinybird accepts datafile keywords in either case, such as TYPE materialized.
    const type = /^TYPE[ \t]+(MATERIALIZED|COPY)\b/im.exec(node)?.[1]?.toUpperCase();
    if (!type) continue;
    const targetField = type === 'MATERIALIZED' ? 'DATASOURCE' : 'TARGET_DATASOURCE';
    const target = new RegExp(`^${targetField}[ \\t]+(\\w+)[ \\t]*\\r?$`, 'im').exec(node)?.[1];
    if (!target) {
      throw new Error(`${path}: ${type} node ${node.split(/\s/)[0]} is missing ${targetField}`);
    }
    writes.add(target);
  }

  return { path, reads, writes };
}

/** Every pipe in the directories the Tinybird project includes. */
export function tinybirdPipes(root = repoRoot) {
  const datasources = new Set(tinybirdDatasources(root));
  const { include } = JSON.parse(readFileSync(join(root, 'tinybird.config.json'), 'utf8')) as {
    include: string[];
  };
  return globSync(
    include.map((dir) => `${dir}/**/*.pipe`),
    { cwd: root },
  )
    .sort()
    .map((path) => pipeDatasources(path, readFileSync(join(root, path), 'utf8'), datasources));
}
