import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { repoRoot, workspaceDirectories } from './source-scan';

interface PackageManifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

type CargoDependency = string | { path?: string; workspace?: boolean };
type CargoDependencies = Record<string, CargoDependency>;

interface CargoDependencySections {
  dependencies?: CargoDependencies;
  'dev-dependencies'?: CargoDependencies;
  'build-dependencies'?: CargoDependencies;
}

interface CargoManifest extends CargoDependencySections {
  target?: Record<string, CargoDependencySections>;
  workspace?: {
    members?: string[];
    exclude?: string[];
    dependencies?: CargoDependencies;
  };
}

function readCargo(file: string): CargoManifest {
  return parseToml(readFileSync(file, 'utf8'));
}

function cargoDependencyEntries(sections: CargoDependencySections) {
  return [
    sections.dependencies,
    sections['dev-dependencies'],
    sections['build-dependencies'],
  ].flatMap((dependencies) => Object.entries(dependencies ?? {}));
}

function cargoDependencyDirectory(
  name: string,
  dependency: CargoDependency,
  manifest: string,
  root: string,
  inherited: CargoDependencies,
): string | undefined {
  if (typeof dependency === 'string') return;
  if (!dependency.workspace) {
    return dependency.path && resolve(dirname(manifest), dependency.path);
  }

  const workspaceDependency = inherited[name];
  if (!workspaceDependency) {
    throw new Error(`${relative(root, manifest)} inherits undeclared Cargo dependency ${name}`);
  }
  if (typeof workspaceDependency !== 'string' && workspaceDependency.path) {
    return resolve(root, workspaceDependency.path);
  }
}

/** Direct dependencies between the repository-relative app and package directories. */
export function workspaceDependencies(root = repoRoot): Map<string, Set<string>> {
  const directories = workspaceDirectories(root);
  const dependencies = new Map(directories.map((dir) => [dir, new Set<string>()]));
  const packages = new Map<string, PackageManifest>();
  for (const dir of directories) {
    const file = join(root, dir, 'package.json');
    if (existsSync(file)) packages.set(dir, JSON.parse(readFileSync(file, 'utf8')));
  }
  const packageDirectories = new Map([...packages].map(([dir, { name }]) => [name, dir]));
  for (const [dir, pkg] of packages) {
    for (const section of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
      for (const name of Object.keys(section ?? {})) {
        const target = packageDirectories.get(name);
        if (target && target !== dir) dependencies.get(dir)!.add(target);
      }
    }
  }

  const rootManifest = join(root, 'Cargo.toml');
  const workspace = existsSync(rootManifest) ? readCargo(rootManifest).workspace : undefined;
  const manifests = globSync(
    [...directories, ...(workspace?.members ?? [])].map((path) => join(path, 'Cargo.toml')),
    { cwd: root, exclude: workspace?.exclude },
  );
  const memberDirectories = new Map<string, string>();
  for (const manifest of manifests) {
    const dir = manifest.split('/').slice(0, 2).join('/');
    // A member can be nested inside its workspace directory, as with Desktop's src-tauri.
    if (dependencies.has(dir)) memberDirectories.set(resolve(root, dirname(manifest)), dir);
  }

  for (const [crate, dir] of memberDirectories) {
    const manifest = join(crate, 'Cargo.toml');
    const cargo = readCargo(manifest);
    const entries = [cargo, ...Object.values(cargo.target ?? {})].flatMap(cargoDependencyEntries);
    for (const [name, dependency] of entries) {
      const path = cargoDependencyDirectory(
        name,
        dependency,
        manifest,
        root,
        workspace?.dependencies ?? {},
      );
      const target = path && memberDirectories.get(path);
      if (target && target !== dir) dependencies.get(dir)!.add(target);
    }
  }
  return dependencies;
}
