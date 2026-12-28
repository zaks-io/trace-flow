import type { RecapProviders } from './recapSchema';

export interface ProviderRow {
  day: string;
  provider: string;
  provider_turns: number;
}

type Leader = [period: string, provider: string];

const DAY_MS = 24 * 60 * 60 * 1000;

const add = (totals: Map<string, number>, key: string, amount: number) =>
  totals.set(key, (totals.get(key) ?? 0) + amount);

const ranked = (totals: Map<string, number>) =>
  [...totals].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1));

/** The Monday that starts the week of a day. */
function weekOf(day: string): string {
  const at = Date.parse(day);
  const sinceMonday = (new Date(at).getUTCDay() + 6) % 7;
  return new Date(at - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

/** Who took most turns in each period. A tie stays with the provider already in front. */
function leadersBy(rows: ProviderRow[], periodOf: (day: string) => string): Leader[] {
  const periods = new Map<string, Map<string, number>>();
  for (const { day, provider, provider_turns } of rows) {
    const period = periodOf(day);
    if (!periods.has(period)) periods.set(period, new Map());
    add(periods.get(period)!, provider, provider_turns);
  }
  let current = '';
  return [...periods]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([period, turns]): Leader => {
      const [first] = ranked(turns);
      if (turns.get(current) !== first![1]) current = first![0];
      return [period, current];
    });
}

const changes = (leaders: Leader[]) =>
  leaders.filter(([, provider], index) => index > 0 && provider !== leaders[index - 1]![1]).length;

function longestLead(leaders: Leader[]): RecapProviders['longestLead'] {
  const runs: { provider: string; from: string; to: string; days: number }[] = [];
  for (const [day, provider] of leaders) {
    const run = runs[runs.length - 1];
    if (run?.provider === provider) {
      run.to = day;
      run.days += 1;
    } else {
      runs.push({ provider, from: day, to: day, days: 1 });
    }
  }
  return runs.sort((a, b) => b.days - a.days)[0] ?? null;
}

export function summarizeProviders(rows: ProviderRow[]): {
  leaders: Map<string, string>;
  providers: RecapProviders;
} {
  const turns = new Map<string, number>();
  for (const { provider, provider_turns } of rows) add(turns, provider, provider_turns);
  const daily = leadersBy(rows, (day) => day);
  const daysLed = new Map<string, number>();
  for (const [, provider] of daily) add(daysLed, provider, 1);
  return {
    leaders: new Map(daily),
    providers: {
      dailyChanges: changes(daily),
      weeklyChanges: changes(leadersBy(rows, weekOf)),
      longestLead: longestLead(daily),
      ranked: ranked(turns).map(([provider, total]) => ({
        provider,
        turns: total,
        daysLed: daysLed.get(provider) ?? 0,
      })),
    },
  };
}
