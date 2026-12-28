import { DOT_COUNT, type Dot, type Layout } from './layouts/dots';
import type { Tone } from './tones';

const MOVE_MS = 1500;
const STAGGER_MS = 900;
/** How long a scene's own motion takes to reach full strength. */
const SETTLE_MS = 2500;

/** x, y, width, height, corner, turn, line, red, green, blue: everything that moves. */
const FIELDS = 10;

/** `glide` carries the dots over; `drop` lets them fall into place. */
export type Arrival = 'glide' | 'drop';

function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function colorOf({ role }: Dot, tone: Tone): string {
  return typeof role === 'number' ? tone.series[role % tone.series.length] : tone[role];
}

function fieldsOf(dot: Dot, tone: Tone): number[] {
  const width = dot.width ?? dot.radius * 2;
  const height = dot.height ?? dot.radius * 2;
  const half = Math.min(width, height) / 2;
  // An outline as thick as the shape is a solid shape, so one can grow out of the other.
  return [
    dot.x,
    dot.y,
    width,
    height,
    Math.min(dot.corner ?? half, half),
    dot.turn ?? 0,
    Math.min(dot.line ?? half, half),
    ...channels(colorOf(dot, tone)),
  ];
}

const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

function fall(t: number): number {
  if (t < 0.6) return (t / 0.6) ** 2;
  if (t < 0.85) return 1 - 0.05 * (1 - ((t - 0.725) / 0.125) ** 2);
  return 1;
}

/**
 * Moves one set of dots from scene to scene. A new target starts from wherever the dots are, so
 * skipping ahead never jumps. Nothing runs once they arrive, unless the scene has motion of its own.
 */
export class DotEngine {
  private readonly now = new Float32Array(DOT_COUNT * FIELDS);
  private readonly from = new Float32Array(DOT_COUNT * FIELDS);
  private readonly to = new Float32Array(DOT_COUNT * FIELDS);
  private frame = 0;
  private started = 0;
  private placed = false;
  private arrival: Arrival = 'glide';
  private motion: Layout['motion'];
  private size = { width: 0, height: 0, scale: 1 };

  constructor(private readonly context: CanvasRenderingContext2D) {}

  resize(width: number, height: number, scale: number) {
    const { canvas } = this.context;
    this.size = { width, height, scale };
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    this.draw();
  }

  /** With `snap` the dots jump to their places, and only the scene's own motion carries on. */
  show(
    { dots, motion }: Layout,
    tone: Tone,
    arrival: Arrival,
    { animate, snap }: { animate: boolean; snap: boolean },
  ) {
    if (dots.length !== DOT_COUNT) throw new Error(`A scene must place all ${DOT_COUNT} dots`);
    dots.forEach((dot, index) => this.to.set(fieldsOf(dot, tone), index * FIELDS));
    cancelAnimationFrame(this.frame);
    this.arrival = arrival;
    this.motion = motion;
    const still = !animate || snap;
    if (still) this.now.set(this.to);
    else if (!this.placed) this.scatter();
    this.placed = true;
    if (still) this.draw();
    if (still && !(animate && motion)) return;
    this.from.set(this.now);
    this.started = performance.now() - (still ? MOVE_MS : 0);
    this.frame = requestAnimationFrame(this.step);
  }

  stop() {
    cancelAnimationFrame(this.frame);
  }

  /** The very first scene assembles from below the stage. */
  private scatter() {
    const { width, height } = this.size;
    this.now.set(this.to);
    for (let index = 0; index < DOT_COUNT; index++) {
      this.now[index * FIELDS] = width / 2 + Math.sin(index * 12.9898) * width * 0.4;
      this.now[index * FIELDS + 1] = height * 1.1 + (index % 30) * 6;
    }
  }

  private readonly step = (time: number) => {
    const { now, from, to, motion } = this;
    const elapsed = time - this.started;
    const strength = Math.min(Math.max(elapsed - MOVE_MS, 0) / SETTLE_MS, 1);
    for (let index = 0; index < DOT_COUNT; index++) {
      const t = Math.min(Math.max((elapsed - (index / DOT_COUNT) * STAGGER_MS) / MOVE_MS, 0), 1);
      const eased = ease(t);
      const at = index * FIELDS;
      for (let field = at; field < at + FIELDS; field++) {
        now[field] = from[field] + (to[field] - from[field]) * eased;
      }
      if (this.arrival === 'drop') {
        now[at] = from[at] + (to[at] - from[at]) * ease(Math.min(t / 0.6, 1));
        now[at + 1] = from[at + 1] + (to[at + 1] - from[at + 1]) * fall(t);
      }
      if (motion && strength > 0) {
        const stray = motion(index, (elapsed - MOVE_MS) / 1000);
        now[at] += stray.x * strength;
        now[at + 1] += stray.y * strength;
      }
    }
    this.draw();
    if (motion || elapsed < MOVE_MS + STAGGER_MS) this.frame = requestAnimationFrame(this.step);
  };

  private draw() {
    const { context, now } = this;
    const { width, height, scale } = this.size;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    for (let at = 0; at < now.length; at += FIELDS) {
      const [x, y, wide, tall, corner, turn, line] = now.subarray(at, at + 7);
      if (wide <= 0 || tall <= 0) continue;
      const color = `rgb(${now[at + 7] | 0} ${now[at + 8] | 0} ${now[at + 9] | 0})`;
      const half = Math.min(wide, tall) / 2;
      const inset = line < half - 0.05 ? line / 2 : 0;
      const [cos, sin] = [Math.cos(turn) * scale, Math.sin(turn) * scale];
      context.setTransform(cos, sin, -sin, cos, x * scale, y * scale);
      context.beginPath();
      context.roundRect(
        inset - wide / 2,
        inset - tall / 2,
        wide - inset * 2,
        tall - inset * 2,
        Math.max(Math.min(corner, half) - inset, 0),
      );
      if (inset > 0) {
        context.strokeStyle = color;
        context.lineWidth = line;
        context.stroke();
      } else {
        context.fillStyle = color;
        context.fill();
      }
    }
  }
}
