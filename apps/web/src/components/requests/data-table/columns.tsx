'use client';

import type { ColumnDef, VisibilityState } from '@tanstack/react-table';
import { parseSpanAttributes } from '@trace-flow/spans';
import { GEN_AI, normalizeSpanStatus, statusLabel } from '@trace-flow/otel-conventions';
import { cn } from '@/lib/utils';
import { formatNumber, formatRelativeTime } from '@/lib/format';
import type { RequestRow } from '@/types/requests';
import { ModelPill } from '@/components/traces/spans-table/ModelPill';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MetricCell } from '../MetricCell';
import { UnavailableMetric } from '../UnavailableMetric';
import { formatRequestCost, readRequestCost, type RequestCost } from '../requestCost';
import { NO_HTTP_STATUS, readHttpStatus } from '../requestHttpStatus';
import {
  formatRequestCacheHitRate,
  readCacheHitRate,
  readInputTokens,
  readOutputTokens,
  readTotalTokens,
  type StoredMetric,
} from '../requestUsage';
import { accountColumns } from './accountColumns';

function getSpanAttribute(row: RequestRow, key: string): string | undefined {
  return parseSpanAttributes(row.SpanAttributes)[key];
}

function formatTimestamp(nanoseconds: number) {
  const milliseconds = nanoseconds / 1_000_000;
  return new Date(milliseconds).toLocaleString();
}

function formatDurationNs(nanoseconds: number) {
  const milliseconds = nanoseconds / 1_000_000;
  if (milliseconds < 1) return `${(milliseconds * 1000).toFixed(0)}μs`;
  if (milliseconds < 1000) return `${milliseconds.toFixed(1)}ms`;
  return `${(milliseconds / 1000).toFixed(2)}s`;
}

function truncateId(id: string) {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-8)}` : id;
}

export const allColumns: ColumnDef<RequestRow>[] = [
  {
    id: 'aiProvider',
    accessorFn: (row) => getSpanAttribute(row, GEN_AI.SYSTEM),
    header: 'Provider',
    cell: ({ getValue }) => {
      const value = getValue<string | undefined>();
      return value ? (
        <span className="text-muted-foreground">{value}</span>
      ) : (
        <span className="text-muted-foreground/50">-</span>
      );
    },
    meta: { category: 'ai', label: 'Provider' },
  },
  {
    id: 'aiModel',
    accessorFn: (row) => {
      const attrs = parseSpanAttributes(row.SpanAttributes);
      return { model: attrs[GEN_AI.REQUEST_MODEL], provider: attrs[GEN_AI.SYSTEM] };
    },
    header: 'Model',
    cell: ({ getValue }) => {
      const { model, provider } = getValue<{ model?: string; provider?: string }>();
      return model ? (
        <ModelPill model={model} provider={provider} />
      ) : (
        <span className="text-muted-foreground/50">-</span>
      );
    },
    meta: { category: 'ai', label: 'Model' },
  },
  {
    id: 'operation',
    accessorKey: 'BaggageOperation',
    header: 'Operation',
    cell: ({ getValue }) => {
      const value = getValue<string>();
      return value ? (
        <span className="text-sm font-medium text-foreground">{value}</span>
      ) : (
        <UnavailableMetric label="Operation" note="No operation was recorded." />
      );
    },
    meta: { category: 'standard', label: 'Operation' },
  },
  ...accountColumns,
  {
    id: 'duration',
    accessorKey: 'Duration',
    header: 'Duration',
    size: 100,
    cell: ({ getValue }) => {
      const ns = getValue<number>();
      const ms = ns / 1_000_000;
      return (
        <span className={`font-mono text-sm tabular-nums ${ms > 5000 ? 'text-amber-400' : ''}`}>
          {formatDurationNs(ns)}
        </span>
      );
    },
    meta: { category: 'standard', label: 'Duration' },
  },
  {
    id: 'promptTokens',
    accessorFn: (row) => readInputTokens(parseSpanAttributes(row.SpanAttributes)),
    header: 'Prompt',
    cell: ({ getValue }) => (
      <MetricCell
        label="Prompt tokens"
        metric={getValue<StoredMetric>()}
        qualifier="Partial"
        format={formatNumber}
        className="font-mono text-sm tabular-nums text-muted-foreground"
      />
    ),
    meta: { category: 'ai', label: 'Prompt Tokens' },
  },
  {
    id: 'completionTokens',
    accessorFn: (row) => readOutputTokens(parseSpanAttributes(row.SpanAttributes)),
    header: 'Completion',
    cell: ({ getValue }) => (
      <MetricCell
        label="Completion tokens"
        metric={getValue<StoredMetric>()}
        qualifier="Partial"
        format={formatNumber}
        className="font-mono text-sm tabular-nums text-muted-foreground"
      />
    ),
    meta: { category: 'ai', label: 'Completion Tokens' },
  },
  {
    id: 'cost',
    accessorFn: (row) => readRequestCost(parseSpanAttributes(row.SpanAttributes)),
    header: 'Cost',
    cell: ({ getValue }) => {
      const cost = getValue<RequestCost>();
      return (
        <MetricCell
          label="Cost"
          metric={cost}
          format={formatRequestCost}
          className="font-mono text-sm text-emerald-400"
          qualifier={cost.status}
        />
      );
    },
    meta: { category: 'ai', label: 'Cost' },
  },
  {
    id: 'cacheHitRate',
    accessorFn: (row) => readCacheHitRate(parseSpanAttributes(row.SpanAttributes)),
    header: 'Cache',
    cell: ({ getValue }) => {
      const rate = getValue<StoredMetric>();
      const percent = rate.value ?? 0;
      return (
        <MetricCell
          label="Cache hit rate"
          metric={rate}
          format={formatRequestCacheHitRate}
          className={cn(
            'font-mono text-sm',
            percent >= 80
              ? 'text-emerald-400'
              : percent >= 50
                ? 'text-amber-400'
                : 'text-muted-foreground',
          )}
        />
      );
    },
    meta: { category: 'ai', label: 'Cache Hit Rate' },
  },
  {
    id: 'httpStatusCode',
    accessorFn: (row) => readHttpStatus(parseSpanAttributes(row.SpanAttributes)),
    header: 'HTTP',
    cell: ({ getValue }) => {
      const status = getValue<number | null>();
      if (status === null) {
        return <UnavailableMetric label="HTTP status" note={NO_HTTP_STATUS} />;
      }
      return (
        <span
          className={cn(
            'font-mono text-xs',
            status >= 200 && status < 300 && 'text-emerald-400',
            status >= 400 && status < 500 && 'text-amber-400',
            status >= 500 && 'text-destructive',
          )}
        >
          {status}
        </span>
      );
    },
    meta: { category: 'http', label: 'HTTP Status' },
  },
  {
    id: 'receivedAt',
    accessorKey: 'ReceivedAt',
    header: 'Time',
    size: 100,
    cell: ({ getValue }) => {
      const ns = getValue<number>();
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="tabular-nums text-muted-foreground text-sm cursor-default">
              {formatRelativeTime(ns)}
            </span>
          </TooltipTrigger>
          <TooltipContent side="left">
            <span className="text-xs">{formatTimestamp(ns)}</span>
          </TooltipContent>
        </Tooltip>
      );
    },
    meta: { category: 'standard', label: 'Time' },
  },
  // Hidden by default — available in column toggle
  {
    id: 'traceId',
    accessorKey: 'TraceId',
    header: 'Trace ID',
    cell: ({ getValue }) => {
      const value = getValue<string>();
      return (
        <code className="rounded bg-muted/50 px-1.5 py-0.5 font-mono text-xs" title={value}>
          {truncateId(value)}
        </code>
      );
    },
    meta: { category: 'standard', label: 'Trace ID' },
  },
  {
    id: 'statusCode',
    accessorKey: 'StatusCode',
    header: 'Status',
    cell: ({ getValue }) => {
      const status = normalizeSpanStatus(getValue<string>());
      return (
        <span
          className={cn(
            'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
            status === 'error'
              ? 'bg-destructive/20 text-destructive'
              : status === 'ok'
                ? 'bg-emerald-500/20 text-emerald-400'
                : 'bg-muted text-muted-foreground',
          )}
        >
          {statusLabel(status)}
        </span>
      );
    },
    meta: { category: 'standard', label: 'Status' },
  },
  {
    id: 'spanName',
    accessorKey: 'SpanName',
    header: 'Request Name',
    cell: ({ getValue }) => <span className="font-medium">{getValue<string>()}</span>,
    meta: { category: 'standard', label: 'Request Name' },
  },
  {
    id: 'serviceName',
    accessorKey: 'ServiceName',
    header: 'Service',
    cell: ({ getValue }) => <span className="text-muted-foreground">{getValue<string>()}</span>,
    meta: { category: 'standard', label: 'Service' },
  },
  {
    id: 'totalTokens',
    accessorFn: (row) => readTotalTokens(parseSpanAttributes(row.SpanAttributes)),
    header: 'Tokens',
    cell: ({ getValue }) => (
      <MetricCell
        label="Tokens"
        metric={getValue<StoredMetric>()}
        format={formatNumber}
        className="font-mono text-sm tabular-nums text-muted-foreground"
      />
    ),
    meta: { category: 'ai', label: 'Total Tokens' },
  },
];

export const defaultColumnVisibility: VisibilityState = {
  aiModel: true,
  aiProvider: true,
  operation: true,
  httpStatusCode: true,
  duration: true,
  promptTokens: true,
  completionTokens: true,
  cost: true,
  cacheHitRate: true,
  receivedAt: true,
  traceId: false,
  statusCode: false,
  spanName: false,
  serviceName: false,
  totalTokens: false,
  source: true,
  upstreamAccount: false,
};
