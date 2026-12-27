import { SOURCE_LABELS } from '@/components/agents/pivot';
import { deriveRepoLabel } from '@/components/agents/repoLabel';

const FAMILIES = new Map([
  ['gpt', 'GPT'],
  ['glm', 'GLM'],
  ['claude', 'Claude'],
]);

/** `claude-opus-5-5` reads as "Claude Opus 5.5". Anything unfamiliar keeps its own words. */
export function modelName(model: string): string {
  const words = model
    .replace(/^.*\//, '')
    .replace(/-\d{8}$/, '')
    // Claude writes its minor version after a dash.
    .replace(/-(\d{1,2})-(\d{1,2})(?=-|$)/, '-$1.$2')
    .split('-')
    .filter(Boolean)
    .map((word) => FAMILIES.get(word) ?? word.charAt(0).toUpperCase() + word.slice(1));
  // OpenAI hyphenates the number onto the name.
  if (words[0] === 'GPT' && words.length > 1) words.splice(0, 2, `GPT-${words[1]}`);
  return words.join(' ');
}

/** For labels with no room for the maker's name. */
export function shortModelName(model: string): string {
  return modelName(model).replace(/^Claude /, '');
}

const PROVIDERS = new Map([
  ['anthropic', 'Anthropic'],
  ['openai', 'OpenAI'],
  ['google', 'Google'],
  ['meta', 'Meta'],
  ['xai', 'xAI'],
  ['cursor', 'Cursor'],
  ['deepseek', 'DeepSeek'],
  ['moonshot', 'Moonshot'],
  ['zai', 'Z.ai'],
  ['alibaba', 'Alibaba'],
  ['mistral', 'Mistral'],
]);

export function providerName(provider: string): string {
  const name = PROVIDERS.get(provider);
  if (!name) throw new Error(`No name for the provider ${provider}`);
  return name;
}

export function agentName(source: string): string {
  return SOURCE_LABELS.get(source) ?? source;
}

/** The repository without its owner, which is nearly always the same one. */
export function projectName(project: { remote: string; path: string; fingerprint: string }) {
  return deriveRepoLabel(project.remote, project.path, project.fingerprint)
    .replace(/^local: /, '')
    .replace(/^.*\//, '');
}

const LANGUAGES = new Map([
  ['ts', 'TypeScript'],
  ['tsx', 'TypeScript'],
  ['mts', 'TypeScript'],
  ['js', 'JavaScript'],
  ['jsx', 'JavaScript'],
  ['mjs', 'JavaScript'],
  ['rs', 'Rust'],
  ['py', 'Python'],
  ['go', 'Go'],
  ['cs', 'C#'],
  ['cpp', 'C++'],
  ['c', 'C'],
  ['h', 'C'],
  ['java', 'Java'],
  ['kt', 'Kotlin'],
  ['swift', 'Swift'],
  ['rb', 'Ruby'],
  ['php', 'PHP'],
  ['gd', 'GDScript'],
  ['sql', 'SQL'],
  ['sh', 'shell scripts'],
  ['css', 'CSS'],
  ['html', 'HTML'],
  ['md', 'Markdown'],
  ['mdx', 'Markdown'],
  ['json', 'JSON'],
  ['yaml', 'YAML'],
  ['yml', 'YAML'],
]);

/** The language edited most, counting its file types together. */
export function topLanguage(extensions: readonly { extension: string; edits: number }[]) {
  const edits = new Map<string, number>();
  for (const { extension, edits: count } of extensions) {
    const language = LANGUAGES.get(extension) ?? `.${extension} files`;
    edits.set(language, (edits.get(language) ?? 0) + count);
  }
  return [...edits].sort(([, a], [, b]) => b - a)[0]?.[0] ?? null;
}
