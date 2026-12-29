import {
  hasProviderColors,
  PROVIDER_ORDER,
  PROVIDER_STEPS,
  type ProviderFamily,
  type ProviderId,
} from '../shared/modelMaker';

/**
 * The scenes' color worlds. Every color comes from the app's own palette in globals.css, written
 * out because the canvas cannot read CSS variables. `series` on night and paper follows the provider order (ADR 0010).
 */
export interface Tone {
  background: string;
  text: string;
  mutedText: string;
  /** The dots a scene is about, the rest of them, and the ones only there for scale. */
  strong: string;
  soft: string;
  faint: string;
  series: readonly string[];
}

const INK = '#17181c';
const PAPER = '#fbfaf6';

const DARK_PROVIDERS = {
  anthropic: ['#d95926', '#f1a185', '#89533e'],
  google: ['#3987e5', '#8ebef8', '#42658b'],
  openai: ['#199e70', '#9cdbbc', '#446a57'],
  meta: ['#b04aab', '#e29dde', '#715a6f'],
  cursor: ['#c98500', '#ffd17b', '#885b09'],
} satisfies Record<ProviderFamily, [string, string, string]>;

const LIGHT_PROVIDERS = {
  anthropic: ['#eb6834', '#a23a0b', '#611e05'],
  google: ['#2a78d6', '#124888', '#052044'],
  openai: ['#1baf7a', '#076f4c', '#043920'],
  meta: ['#9e3699', '#661362', '#2f042c'],
  cursor: ['#eda100', '#a06100', '#5e3600'],
} satisfies Record<ProviderFamily, [string, string, string]>;

export function providerSlot(maker: ProviderId | null, step = 0) {
  if (!hasProviderColors(maker)) return 'soft';
  const count = PROVIDER_STEPS.length;
  return PROVIDER_ORDER.indexOf(maker) * count + (step % count);
}

export const TONES = {
  ember: {
    background: '#ee5a33',
    text: INK,
    mutedText: '#3b1a10',
    strong: PAPER,
    soft: '#7f2a14',
    faint: '#d44a26',
    series: [PAPER, INK, '#ffc9b5', '#7f2a14'],
  },
  night: {
    background: INK,
    text: PAPER,
    mutedText: '#b3b2ad',
    strong: '#ff7a52',
    soft: '#868792',
    faint: '#2f3037',
    series: PROVIDER_ORDER.flatMap((id) => DARK_PROVIDERS[id]),
  },
  sun: {
    background: '#eda100',
    text: INK,
    mutedText: '#3f2c00',
    strong: INK,
    soft: '#8c5e00',
    faint: '#d08d00',
    series: [INK, PAPER, '#8c5e00'],
  },
  paper: {
    background: PAPER,
    text: INK,
    mutedText: '#55565c',
    strong: '#ee5a33',
    soft: '#b9b8b1',
    faint: '#e4e2da',
    series: PROVIDER_ORDER.flatMap((id) => LIGHT_PROVIDERS[id]),
  },
  leaf: {
    background: '#0c6b4a',
    text: PAPER,
    mutedText: '#d3ecdf',
    strong: '#ffd166',
    soft: PAPER,
    faint: '#2a8463',
    series: [PAPER, '#ffd166', '#8fd3b6'],
  },
  plum: {
    background: '#4a3aa7',
    text: PAPER,
    mutedText: '#dcd7f7',
    strong: '#ffb199',
    soft: '#a99fe6',
    faint: '#6758bf',
    series: [PAPER, '#ffb199', '#a99fe6'],
  },
  sky: {
    background: '#1f63b5',
    text: PAPER,
    mutedText: '#dbe8f8',
    strong: '#ffd166',
    soft: '#a9ccf4',
    faint: '#3a7ac8',
    series: [PAPER, '#ffd166', '#a9ccf4'],
  },
} as const satisfies Record<string, Tone>;

export type ToneName = keyof typeof TONES;
