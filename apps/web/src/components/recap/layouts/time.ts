import { DOT_COUNT, center, type Box, type Dot, type Layout } from './dots';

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
];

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
