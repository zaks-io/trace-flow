/**
 * The scenes' color worlds. Every color comes from the app's own palette in globals.css, written
 * out because the canvas cannot read CSS variables. `series` follows the chart slot order (ADR 0010).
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

const LIGHT_SERIES = [
  '#2a78d6',
  '#eb6834',
  '#1baf7a',
  '#eda100',
  '#e87ba4',
  '#008300',
  '#4a3aa7',
  '#e34948',
];
const DARK_SERIES = [
  '#3987e5',
  '#d95926',
  '#199e70',
  '#c98500',
  '#d55181',
  '#008300',
  '#9085e9',
  '#e66767',
];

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
    series: DARK_SERIES,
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
    series: LIGHT_SERIES,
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
