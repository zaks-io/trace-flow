import { DOT_COUNT, type Dot } from './layouts/dots';
import type { Tone } from './tones';

const MOVE_MS = 900;
const STAGGER_MS = 420;

/** x, y, radius, red, green, blue: everything that moves between scenes. */
const FIELDS = 6;

function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function colorOf(dot: Dot, tone: Tone): string {
  return typeof dot.role === 'number' ? tone.series[dot.role % tone.series.length] : tone[dot.role];
}

const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * Moves one set of dots from scene to scene. A new target starts from wherever the dots are, so
 * skipping ahead never jumps, and nothing runs once they arrive.
 */
export class DotEngine {
  private readonly now = new Float32Array(DOT_COUNT * FIELDS);
  private readonly from = new Float32Array(DOT_COUNT * FIELDS);
  private readonly to = new Float32Array(DOT_COUNT * FIELDS);
  private frame = 0;
  private started = 0;
  private placed = false;
  private size = { width: 0, height: 0, scale: 1 };

  constructor(private readonly context: CanvasRenderingContext2D) {}

  resize(width: number, height: number, scale: number) {
    const { canvas } = this.context;
    this.size = { width, height, scale };
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    this.draw();
  }

  show(dots: readonly Dot[], tone: Tone, animate: boolean) {
    if (dots.length !== DOT_COUNT) throw new Error(`A scene must place all ${DOT_COUNT} dots`);
    dots.forEach((dot, index) => {
      this.to.set([dot.x, dot.y, dot.radius, ...channels(colorOf(dot, tone))], index * FIELDS);
    });
    cancelAnimationFrame(this.frame);
    if (!animate || !this.placed) {
      if (animate) this.scatter();
      else this.now.set(this.to);
      this.placed = true;
    }
    this.from.set(this.now);
    if (!animate) return this.draw();
    this.started = performance.now();
    this.frame = requestAnimationFrame(this.step);
  }

  stop() {
    cancelAnimationFrame(this.frame);
  }

  /** The very first scene assembles from a point below the stage. */
  private scatter() {
    const { width, height } = this.size;
    this.now.set(this.to);
    for (let index = 0; index < DOT_COUNT; index++) {
      this.now[index * FIELDS] = width / 2 + Math.sin(index * 12.9898) * width * 0.4;
      this.now[index * FIELDS + 1] = height * 1.1 + (index % 30) * 6;
    }
  }

  private readonly step = (time: number) => {
    const elapsed = time - this.started;
    for (let index = 0; index < DOT_COUNT; index++) {
      const t = ease(
        Math.min(Math.max((elapsed - (index / DOT_COUNT) * STAGGER_MS) / MOVE_MS, 0), 1),
      );
      for (let field = index * FIELDS; field < (index + 1) * FIELDS; field++) {
        this.now[field] = this.from[field] + (this.to[field] - this.from[field]) * t;
      }
    }
    this.draw();
    if (elapsed < MOVE_MS + STAGGER_MS) this.frame = requestAnimationFrame(this.step);
  };

  private draw() {
    const { context, now } = this;
    const { width, height, scale } = this.size;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    for (let at = 0; at < now.length; at += FIELDS) {
      const radius = now[at + 2];
      if (radius <= 0) continue;
      context.fillStyle = `rgb(${now[at + 3] | 0} ${now[at + 4] | 0} ${now[at + 5] | 0})`;
      context.beginPath();
      context.arc(now[at], now[at + 1], radius, 0, Math.PI * 2);
      context.fill();
    }
  }
}
