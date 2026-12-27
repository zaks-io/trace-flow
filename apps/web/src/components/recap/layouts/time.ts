import {
  DOT_COUNT,
  apportion,
  center,
  type Box,
  type Dot,
  type DotRole,
  type Layout,
} from './dots';

export const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export interface CalendarDay {
  month: number;
  date: number;
  /** Turns as a share of the busiest day. */
  weight: number;
  role: DotRole;
}

/** What a color on the drawing means. */
export interface Key {
  text: string;
  detail: string;
  role: DotRole;
}

const KEY_ROW = 26;
const KEY_GAP = 14;

/** Twelve rows of days, each dot as large as the day was busy. */
export function calendarLayout(
  area: Box,
  days: readonly CalendarDay[],
  keys: readonly Key[] = [],
): Layout {
  const keyColumns = area.width < 480 ? 2 : Math.max(keys.length, 1);
  const keyHeight = keys.length > 0 ? Math.ceil(keys.length / keyColumns) * KEY_ROW + KEY_GAP : 0;
  const box = { ...area, height: area.height - keyHeight };
  const gutter = 38;
  const column = (box.width - gutter) / 31;
  const row = Math.min(box.height / 12, column * 2.4);
  const top = center(box).y - row * 6;
  const largest = Math.min(column, row) * 0.62;
  const keyDots = keys.map(({ role }, index): Dot => ({
    x: box.x + gutter + ((index % keyColumns) / keyColumns) * (box.width - gutter) + 6,
    y: top + row * 12 + KEY_GAP + (Math.floor(index / keyColumns) + 0.5) * KEY_ROW,
    radius: 6,
    role,
  }));
  // There are more dots than days, so the extras sit under a day and leave with it.
  const dayDots = Array.from({ length: DOT_COUNT - keys.length }, (_, index): Dot => {
    const day = days[index % days.length];
    return {
      x: box.x + gutter + (day.date - 0.5) * column,
      y: top + (day.month + 0.5) * row,
      radius: largest * (day.weight === 0 ? 0.28 : 0.42 + 0.58 * Math.sqrt(day.weight)),
      role: day.weight === 0 ? 'faint' : day.role,
    };
  });
  const labels: Layout['labels'] = MONTHS.map((text, month) => ({
    x: box.x,
    y: top + (month + 0.5) * row,
    text,
    align: 'start',
  }));
  keys.forEach(({ text, detail }, index) => {
    const { x, y } = keyDots[index];
    labels.push({ x: x + 14, y, text, detail, align: 'start' });
  });
  return { dots: [...dayDots, ...keyDots], labels };
}

export interface MonthMark {
  weight: number;
  role: DotRole;
  caption?: string;
}

/** Twelve clusters in reading order, sized by the month and colored by whoever led it. */
export function monthsLayout(box: Box, months: readonly MonthMark[]): Layout {
  const columns = box.width > box.height * 1.1 ? 4 : 3;
  const rows = 12 / columns;
  const cell = { width: box.width / columns, height: box.height / rows };
  const counts = apportion(months.map(({ weight }) => weight));
  const labelSpace = 40;
  const spacing =
    Math.min(cell.width * 0.44, (cell.height - labelSpace) * 0.48) /
    Math.sqrt(Math.max(...counts, 1));
  const dots: Dot[] = [];
  const labels: Layout['labels'] = [];
  months.forEach((month, index) => {
    const x = box.x + ((index % columns) + 0.5) * cell.width;
    const y = box.y + (Math.floor(index / columns) + 0.5) * cell.height - labelSpace / 2;
    for (let dot = 0; dot < counts[index]; dot++) {
      const angle = dot * Math.PI * (3 - Math.sqrt(5));
      const distance = spacing * Math.sqrt(dot + 0.5);
      dots.push({
        x: x + Math.cos(angle) * distance,
        y: y + Math.sin(angle) * distance,
        radius: spacing * 0.72,
        role: month.role,
      });
    }
    labels.push({
      x,
      y: box.y + (Math.floor(index / columns) + 1) * cell.height - labelSpace / 2,
      text: MONTHS[index],
      detail: month.caption,
      align: 'center',
    });
  });
  return { dots, labels };
}

/** One long thread, wound up so it fits. */
export function spiralLayout(box: Box): Layout {
  const middle = center(box);
  const outer = Math.min(box.width, box.height) * 0.47;
  const loops = 9;
  const dots = Array.from({ length: DOT_COUNT }, (_, index): Dot => {
    // The square root keeps the beads evenly spaced along the thread.
    const along = Math.sqrt((index + 1) / DOT_COUNT);
    const angle = along * loops * Math.PI * 2 - Math.PI / 2;
    return {
      x: middle.x + Math.cos(angle) * along * outer,
      y: middle.y + Math.sin(angle) * along * outer,
      radius: (outer / loops) * (index === DOT_COUNT - 1 ? 0.42 : 0.17),
      role: index === 0 || index === DOT_COUNT - 1 ? 'strong' : 'soft',
    };
  });
  return { dots, labels: [] };
}
