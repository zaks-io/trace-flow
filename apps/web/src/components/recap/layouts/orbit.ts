import { DOT_COUNT, center, type Dot, type Layout, type Space } from './dots';

const RINGS = 7;

/**
 * Rings of dots going around the words in the middle. The bright ones are spread through every
 * ring, and each ring turns a little slower than the one inside it.
 */
export function orbitLayout({ text, stage }: Space, bright: number): Layout {
  const middle = center(text);
  // The smallest ellipse that clears the corners of the words.
  const inner = { x: text.width * Math.SQRT1_2, y: text.height * Math.SQRT1_2 };
  const reach = Math.max(
    Math.min(stage.width / 2 - inner.x, Math.min(middle.y, stage.height - middle.y) - inner.y) *
      0.94,
    Math.min(stage.width, stage.height) * 0.16,
  );
  const gap = reach / RINGS;
  const share = bright / DOT_COUNT;
  const places = Array.from({ length: DOT_COUNT }, (_, index) => {
    const ring = index % RINGS;
    const perRing = Math.ceil(DOT_COUNT / RINGS);
    return {
      angle: (Math.floor(index / RINGS) / perRing + ring * 0.37) * Math.PI * 2,
      rx: inner.x + (ring + 0.6) * gap,
      ry: inner.y + (ring + 0.6) * gap,
      speed: 0.09 / (1 + ring * 0.22),
    };
  });
  const dots = places.map(({ angle, rx, ry }, index): Dot => {
    const isBright = Math.floor((index + 1) * share) > Math.floor(index * share);
    return {
      x: middle.x + Math.cos(angle) * rx,
      y: middle.y + Math.sin(angle) * ry,
      radius: Math.min(gap * 0.32, 8) * (isBright ? 1.15 : 0.7),
      role: isBright ? 'strong' : 'soft',
    };
  });
  return {
    dots,
    labels: [],
    motion: (index, seconds) => {
      const { angle, rx, ry, speed } = places[index];
      const now = angle + seconds * speed;
      return {
        x: (Math.cos(now) - Math.cos(angle)) * rx,
        y: (Math.sin(now) - Math.sin(angle)) * ry,
      };
    },
  };
}
