import { ProviderIcon } from '../shared/ProviderIcon';
import { usageFill } from './usageFill';
import { ArrowDown, ArrowUp } from 'lucide-react';
import type { AgentWindow } from './filters';
import type { UsageChartData } from './pivot';

export function UsageContributions({
  chart,
  period,
  group,
  format,
  invert,
}: {
  chart: UsageChartData;
  period: AgentWindow;
  group: string;
  format: (value: number) => string;
  /** When true an increase reads unfavorable (used for cost). */
  invert: boolean;
}) {
  function cells(current: number, prior: number) {
    const change = Number((current - prior).toFixed(6));
    return (
      <>
        <td className="text-muted-foreground">{chart.comparable ? format(prior) : '—'}</td>
        <td>{format(current)}</td>
        {chart.comparable ? (
          <ChangeCell change={change} invert={invert} format={format} />
        ) : (
          <td className="text-muted-foreground">—</td>
        )}
      </>
    );
  }
  return (
    <div className="mt-4 overflow-x-auto">
      <table className="w-full text-right font-mono text-[11px] tabular-nums sm:text-xs [&_td]:whitespace-nowrap [&_td]:pl-2 [&_th]:py-2">
        <thead className="font-sans text-muted-foreground [&_th]:font-medium">
          <tr>
            <th scope="col" className="text-left">
              {group}
            </th>
            <th scope="col">{period.priorLabel}</th>
            <th scope="col">{period.currentLabel}</th>
            <th scope="col">Change</th>
          </tr>
        </thead>
        <tbody>
          {chart.contributions.map((s) => (
            <tr key={s.id} className="border-t border-border/60">
              <th scope="row" className="text-left font-sans font-medium">
                <span className="flex items-center gap-1.5">
                  <span className="size-2.5 shrink-0 rounded-sm" style={usageFill(s)} />
                  <ProviderIcon maker={s.maker} />
                  <span className="break-all">{s.name}</span>
                </span>
              </th>
              {cells(s.current, s.prior)}
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t border-border font-semibold">
          <tr>
            <th scope="row" className="text-left font-sans">
              Total
            </th>
            {cells(chart.total, chart.prior)}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function ChangeCell({
  change,
  invert,
  format,
}: {
  change: number;
  invert: boolean;
  format: (value: number) => string;
}) {
  // A change that rounds to zero at display precision reads as no change.
  if (!/[1-9]/.test(format(Math.abs(change)))) {
    return <td className="text-muted-foreground">{format(0)}</td>;
  }
  const up = change > 0;
  const Arrow = up ? ArrowUp : ArrowDown;
  return (
    <td className={up !== invert ? 'text-emerald-500' : 'text-red-400'}>
      <span className="inline-flex items-center justify-end gap-0.5">
        <Arrow aria-hidden className="size-3 shrink-0" />
        {(up ? '+' : '') + format(change)}
      </span>
    </td>
  );
}
