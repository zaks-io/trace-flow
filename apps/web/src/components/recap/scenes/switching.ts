import { calendar } from '../facts';
import { calendarLayout, type Key } from '../layouts/time';
import { providerName } from '../names';
import { count, dayName, whole } from '../phrases';
import type { FinishedRecap } from '../types';
import { lines, type Scene } from './scene';

const MAX_KEYS = 4;

const times = (amount: number) => (amount === 1 ? 'once' : `${whole(amount)} times`);

/** How often the leading provider changed, on a calendar colored by who led each day. */
export function switching({ year, stats }: FinishedRecap): Scene | null {
  const { dailyChanges, weeklyChanges, longestLead, ranked } = stats.providers;
  if (dailyChanges === 0 || !longestLead) return null;
  const leaders = ranked
    .filter(({ daysLed }) => daysLed > 0)
    .sort((a, b) => b.daysLed - a.daysLed)
    .slice(0, MAX_KEYS);
  const slots = new Map(leaders.map(({ provider }, slot) => [provider, slot]));
  const otherDays = stats.days.length - leaders.reduce((sum, { daysLed }) => sum + daysLed, 0);
  const keys: Key[] = leaders.map(({ provider, daysLed }, slot) => ({
    text: providerName(provider),
    detail: count(daysLed, 'day'),
    role: slot,
  }));
  if (otherDays > 0) keys.push({ text: 'Other', detail: count(otherDays, 'day'), role: 'soft' });
  return {
    id: 'switching',
    tone: 'paper',
    headline: `Your top provider changed ${times(dailyChanges)}`,
    body: lines(
      'Each day goes to the provider whose models took the most turns. This counts every time the next day went to someone else.',
      weeklyChanges > 0 && `Week by week, the lead changed ${times(weeklyChanges)}.`,
      longestLead.days > 1 &&
        `${providerName(longestLead.provider)} held it longest, from ${dayName(longestLead.from)} to ${dayName(longestLead.to)}.`,
    ),
    layout: (box) =>
      calendarLayout(
        box,
        calendar(year, stats.days).map((day) => ({
          ...day,
          role: slots.get(day.provider ?? '') ?? 'soft',
        })),
        keys,
      ),
  };
}
