import { DOT_COUNT, center, type Box, type Dot, type DotRole, type Layout } from './dots';
import type { CalendarDay } from './time';

/** Rows in the longest spoke. More would only make every dot smaller. */
const MAX_ROWS = 16;
const HOURS = 24;
const FIVE_DAY_SPANS = 73;

interface Spoke {
  weight: number;
  role: DotRole;
}

/**
 * A quiet ring with one dot for every spoke, and spokes as long as their weight. Dots the drawing
 * has no room for sit under the ones it shows, so a sparse year is drawn as boldly as a full one.
 */
function radialDots(box: Box, inner: number, outer: number, spokes: readonly Spoke[]): Dot[] {
  const middle = center(box);
  const lane = (inner * 2 * Math.PI) / spokes.length;
  const peak = Math.max(...spokes.map(({ weight }) => weight), 0);
  const plan = (rows: number) => {
    const step = (outer - inner) / (rows + 1);
    const across = Math.max(1, Math.floor(lane / step));
    const lengths = spokes.map(({ weight }) =>
      weight > 0 ? Math.max(1, Math.round((weight / peak) * rows)) : 0,
    );
    const total = spokes.length + lengths.reduce((sum, length) => sum + length * across, 0);
    return { step, across, lengths, total };
  };
  let rows = MAX_ROWS;
  while (rows > 1 && plan(rows).total > DOT_COUNT) rows--;
  const { step, across, lengths } = plan(rows);
  const radius = Math.min(step, lane) * 0.43;

  const shown = spokes.flatMap(({ role }, index): Dot[] => {
    const angle = (index / spokes.length) * Math.PI * 2 - Math.PI / 2;
    const at = (row: number, aside: number) => ({
      x: middle.x + Math.cos(angle) * (inner + row * step) - Math.sin(angle) * aside,
      y: middle.y + Math.sin(angle) * (inner + row * step) + Math.cos(angle) * aside,
    });
    return [
      { ...at(0, 0), radius: radius * 0.5, role: 'faint' },
      ...Array.from({ length: lengths[index] * across }, (_, dot) => ({
        ...at(Math.floor(dot / across) + 1, ((dot % across) - (across - 1) / 2) * step),
        radius,
        role,
      })),
    ];
  });
  return Array.from({ length: DOT_COUNT }, (_, index) => shown[index % shown.length]);
}

/** A day around a clock face, midnight at the top, each hour as long as it was busy. */
export function clockLayout(box: Box, hours: readonly number[], peak: number): Layout {
  const middle = center(box);
  const outer = Math.min(box.width, box.height) * 0.48;
  const inner = outer * 0.42;
  const dots = radialDots(
    box,
    inner,
    outer,
    Array.from({ length: HOURS }, (_, hour) => ({
      weight: hours[hour],
      role: hour === peak ? 'strong' : 'soft',
    })),
  );
  const labels = [
    { text: 'midnight', x: 0, y: -1 },
    { text: '6 am', x: 1, y: 0 },
    { text: 'noon', x: 0, y: 1 },
    { text: '6 pm', x: -1, y: 0 },
  ].map(({ text, x, y }) => ({
    text,
    x: middle.x + x * inner * 0.62,
    y: middle.y + y * inner * 0.7,
    align: 'center' as const,
  }));
  return { dots, labels };
}

/**
 * The year as one closed shape: January at the top, clockwise, a spoke for every five days, as long
 * as they were busy and colored by the model that led the month. Nobody else's looks the same.
 */
export function signatureLayout(
  box: Box,
  days: readonly Pick<CalendarDay, 'month' | 'weight'>[],
  roles: readonly DotRole[],
): Layout {
  const outer = Math.min(box.width, box.height) * 0.48;
  const spokes = Array.from({ length: FIVE_DAY_SPANS }, (_, span) => {
    const covered = days.slice(
      Math.floor((span / FIVE_DAY_SPANS) * days.length),
      Math.floor(((span + 1) / FIVE_DAY_SPANS) * days.length),
    );
    return {
      weight: covered.reduce((sum, day) => sum + day.weight, 0),
      role: roles[covered[0].month],
    };
  });
  return { dots: radialDots(box, outer * 0.38, outer, spokes), labels: [] };
}
