import { formatNumber } from '@/lib/format';

const SCALES = [
  [1e12, 'trillion'],
  [1e9, 'billion'],
  [1e6, 'million'],
] as const;

/** "336.5 billion" for headlines, where a suffix would be missed. */
export function spelled(value: number): string {
  for (const [size, word] of SCALES) {
    if (value >= size) return `${Number((value / size).toFixed(1))} ${word}`;
  }
  return whole(value);
}

export function whole(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

/** Whole dollars once there are enough of them that cents are noise. */
export function dollars(value: number): string {
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: value >= 100 ? 0 : 2,
  });
}

export function shortDollars(value: number): string {
  return value >= 1000 ? `$${formatNumber(value)}` : dollars(value);
}

export function count(value: number, one: string, many = `${one}s`): string {
  return `${value === 1 ? '1' : whole(value)} ${value === 1 ? one : many}`;
}

export function percent(part: number, total: number): string {
  if (total === 0) return '0%';
  const share = (part / total) * 100;
  if (share > 0 && share < 1) return 'under 1%';
  if (share > 99 && share < 100) return 'over 99%';
  return `${Math.round(share)}%`;
}

/** `2026-06-01` as "June 1". The day is already in the person's own time zone. */
export function dayName(day: string, month: 'long' | 'short' = 'long'): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    month,
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** A recap built before the person ever signed in is in UTC, so its hours have to say so. */
export const inUtc = (timeZone: string) => timeZone === 'UTC';

/** A moment as "December 7 at 3 pm", where the person was if that is known. */
export function momentName(at: number, timeZone: string): string {
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Date(at).toLocaleString('en-US', { timeZone, ...options });
  const hour = Number(part({ hour: 'numeric', hourCycle: 'h23' }));
  return `${part({ month: 'long', day: 'numeric' })} at ${hourName(hour)}${inUtc(timeZone) ? ' UTC' : ''}`;
}

export function hourName(hour: number): string {
  if (hour === 0) return 'midnight';
  if (hour === 12) return 'noon';
  return `${hour % 12} ${hour < 12 ? 'am' : 'pm'}`;
}

const MINUTE = 60_000;

export function duration(ms: number): string {
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 90) return count(Math.max(minutes, 1), 'minute');
  const hours = Math.round(minutes / 60);
  return hours < 48 ? count(hours, 'hour') : count(Math.round(hours / 24), 'day');
}
