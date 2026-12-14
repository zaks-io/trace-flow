'use client';

import { Activity, Fragment, useState, useMemo, useRef } from 'react';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import type { FunctionReturnType } from 'convex/server';
import { useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import {
  Activity as ActivityIcon,
  DollarSign,
  Hash,
  Layers,
  Server,
  Cpu,
  Timer,
  Key,
} from 'lucide-react';
import { useApiKeyMap } from '@/hooks/useApiKeyMap';
import {
  TIME_RANGES,
  costChartConfig,
  tokensChartConfig,
  requestsChartConfig,
  durationChartConfig,
  type TimeRange,
  type TimeseriesMetric,
} from './types';
import { useUsageData } from './useUsageData';
import { SummaryCards } from './SummaryCards';
import { LlmCostDistributionCard } from './LlmCostDistributionCard';
import { CostTimeseriesChart } from './CostTimeseriesChart';
import { CostBreakdownChart } from './CostBreakdownChart';
import { OperationTable } from './OperationTable';
import { ModelComparisonTable } from './ModelComparisonTable';
import { ProviderBreakdownChart } from './ProviderBreakdownChart';
import { ApiKeyBreakdownTable } from './ApiKeyBreakdownTable';
import { UpstreamAccountSection } from './UpstreamAccountSection';
import { FilterDropdown } from './FilterDropdown';
import { CostTailRiskTable } from './CostTailRiskTable';
import { TokenRatioDriftTable } from './TokenRatioDriftTable';

const METRIC_META = {
  cost: { label: 'Cost Over Time', icon: DollarSign, config: costChartConfig },
  tokens: { label: 'Tokens Over Time', icon: Hash, config: tokensChartConfig },
  requests: { label: 'Requests Over Time', icon: ActivityIcon, config: requestsChartConfig },
  duration: { label: 'Duration Over Time', icon: Timer, config: durationChartConfig },
} satisfies Record<
  TimeseriesMetric,
  {
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    config: Record<string, { label: string; color: string }>;
  }
>;

// Keep account subscriptions alive across tab switches while pausing report queries.
export function UsageAnalytics({ active = true }: { active?: boolean }) {
  const apiKeys = useQuery(api.apiKeys.listAnalytics);
  const billingSummary = useQuery(api.billing.subscriptions.getBillingSummaryForCurrentUser);
  return (
    <Activity mode={active ? 'visible' : 'hidden'}>
      <UsageReports apiKeys={apiKeys} billingSummary={billingSummary} />
    </Activity>
  );
}

function UsageReports({
  apiKeys,
  billingSummary,
}: {
  apiKeys: FunctionReturnType<typeof api.apiKeys.listAnalytics> | undefined;
  billingSummary:
    | FunctionReturnType<typeof api.billing.subscriptions.getBillingSummaryForCurrentUser>
    | undefined;
}) {
  const [timeRange, setTimeRange] = useState<TimeRange>('this-month');
  const [metric, setMetric] = useState<TimeseriesMetric>('cost');
  const [providerFilter, setProviderFilter] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [operationFilter, setOperationFilter] = useState('');
  const [apiKeyFilter, setApiKeyFilter] = useState('');

  const apiKeyMap = useApiKeyMap(apiKeys);

  const {
    filterParams,
    summary,
    prevSummary,
    requestStats,
    timeseries,
    models,
    providers,
    operations,
    apiKeyRows,
    forecast,
    tailRiskRows,
    tokenRatioRows,
    loading,
    hasError,
  } = useUsageData({
    timeRange,
    providerFilter,
    modelFilter,
    operationFilter,
    apiKeyFilter,
  });

  // Accumulate filter options so they persist across filter changes
  const seenProviders = useRef(new Set<string>());
  const seenModels = useRef(new Set<string>());
  const seenOperations = useRef(new Set<string>());

  const prevTimeRange = useRef(timeRange);
  if (prevTimeRange.current !== timeRange) {
    seenProviders.current.clear();
    seenModels.current.clear();
    seenOperations.current.clear();
    prevTimeRange.current = timeRange;
  }

  providers.forEach((p) => seenProviders.current.add(p.provider));
  models.forEach((m) => seenModels.current.add(m.model));
  operations.forEach((o) => seenOperations.current.add(o.operation));

  const providerOptions = Array.from(seenProviders.current);
  const modelOptions = Array.from(seenModels.current);
  const operationOptions = Array.from(seenOperations.current);
  const apiKeyOptions = useMemo(() => Array.from(apiKeyMap.keys()), [apiKeyMap]);
  const MetricIcon = METRIC_META[metric].icon;

  // The cost-distribution card characterizes ONE slice. Surface which dimension is active so the
  // reading is unambiguous; with no single filter it's the whole account.
  const distributionDimensionLabel = useMemo(() => {
    if (apiKeyFilter) return `API key · ${apiKeyMap.get(apiKeyFilter) ?? apiKeyFilter}`;
    if (operationFilter) return `operation · ${operationFilter}`;
    if (modelFilter) return `model · ${modelFilter}`;
    return 'all requests';
  }, [apiKeyFilter, operationFilter, modelFilter, apiKeyMap]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-sm font-medium">LLM Request Analytics</h1>
        <div className="flex-1" />
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap rounded-lg border border-border bg-card">
            {TIME_RANGES.map((range, i) => (
              <Fragment key={range.value}>
                {i === 2 && <div className="my-1 w-px bg-border" />}
                <button
                  onClick={() => setTimeRange(range.value)}
                  className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                    timeRange === range.value
                      ? 'bg-primary/10 text-primary'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {range.label}
                </button>
              </Fragment>
            ))}
          </div>
          <FilterDropdown
            label="Provider"
            value={providerFilter}
            options={providerOptions}
            onChange={setProviderFilter}
          />
          <FilterDropdown
            label="Model"
            value={modelFilter}
            options={modelOptions}
            onChange={setModelFilter}
          />
          <FilterDropdown
            label="Operation"
            value={operationFilter}
            options={operationOptions}
            onChange={setOperationFilter}
          />
          <FilterDropdown
            label="API Key"
            value={apiKeyFilter}
            options={apiKeyOptions}
            onChange={setApiKeyFilter}
            labelMap={apiKeyMap}
          />
        </div>
      </div>

      {hasError && (
        <div className="mb-6 rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-400">
          Failed to load usage data. Please try refreshing.
        </div>
      )}

      {billingSummary?.subscription && (
        <div className="mb-6 rounded-lg bg-card/40 p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-muted-foreground">
              Billing status:{' '}
              <span className="font-medium text-foreground">
                {billingSummary.subscription.status ?? 'active'}
              </span>
              {' • '}Included units: {billingSummary.subscription.monthlyUnits.toLocaleString()}
              {billingSummary.currentPeriodEnd > 0 && (
                <>
                  {' • '}Resets: {new Date(billingSummary.currentPeriodEnd).toLocaleDateString()}
                </>
              )}
            </div>
            <a className="text-primary hover:underline" href="/app/settings/billing">
              Manage billing
            </a>
          </div>
          {billingSummary.totalAvailable > 0 && (
            <div className="mt-3">
              <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {billingSummary.totalUsed.toLocaleString()} /{' '}
                  {billingSummary.totalAvailable.toLocaleString()} units used
                </span>
                <span>{billingSummary.remaining.toLocaleString()} remaining</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full transition-all ${
                    billingSummary.totalUsed / billingSummary.totalAvailable > 0.9
                      ? 'bg-red-500'
                      : billingSummary.totalUsed / billingSummary.totalAvailable > 0.7
                        ? 'bg-amber-500'
                        : 'bg-primary'
                  }`}
                  style={{
                    width: `${Math.min(100, (billingSummary.totalUsed / billingSummary.totalAvailable) * 100)}%`,
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      <div className="space-y-8">
        <SummaryCards
          loading={loading}
          summary={summary}
          prevSummary={prevSummary}
          requestStats={requestStats}
          forecast={forecast}
        />

        {loading.requestStats ? (
          <AnalyticsSkeleton label="request cost distribution" variant="chart" className="h-64" />
        ) : (
          <LlmCostDistributionCard
            requestStats={requestStats}
            dimensionLabel={distributionDimensionLabel}
          />
        )}

        <div className="grid gap-6 xl:grid-cols-2">
          <div className="rounded-xl bg-card/40 p-6">
            <div className="mb-4 flex items-center gap-2">
              <DollarSign className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">Request Cost Tail Risk</h2>
            </div>
            {loading.tailRisk || apiKeys === undefined ? (
              <AnalyticsSkeleton label="request cost tail risk" />
            ) : (
              <CostTailRiskTable data={tailRiskRows} apiKeyMap={apiKeyMap} />
            )}
          </div>

          <div className="rounded-xl bg-card/40 p-6">
            <div className="mb-4 flex items-center gap-2">
              <Hash className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">Token Ratio Drift</h2>
            </div>
            {loading.tokenRatio ? (
              <AnalyticsSkeleton label="token ratio drift" />
            ) : (
              <TokenRatioDriftTable data={tokenRatioRows} />
            )}
          </div>
        </div>

        <div className="rounded-xl bg-card/40 p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <MetricIcon className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">{METRIC_META[metric].label}</h2>
            </div>
            <div className="flex flex-wrap rounded-lg border border-border bg-background">
              {(['cost', 'tokens', 'requests', 'duration'] as TimeseriesMetric[]).map((m) => (
                <button
                  key={m}
                  onClick={() => setMetric(m)}
                  className={`px-3 py-1 text-xs font-medium capitalize transition-colors ${
                    metric === m
                      ? 'bg-primary/10 text-primary'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
          <div className="mb-3 flex flex-wrap gap-3 text-xs">
            {Object.entries(METRIC_META[metric].config).map(([key, cfg]) => (
              <span key={key} className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: cfg.color }} />
                <span className="text-muted-foreground">{String(cfg.label)}</span>
              </span>
            ))}
          </div>
          {loading.timeseries ? (
            <AnalyticsSkeleton label="usage over time" variant="chart" className="h-64" />
          ) : (
            <CostTimeseriesChart data={timeseries} metric={metric} />
          )}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-xl bg-card/40 p-6">
            <div className="mb-4 flex items-center gap-2">
              <DollarSign className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">Cost Breakdown</h2>
            </div>
            {loading.summary ? (
              <AnalyticsSkeleton label="cost breakdown" />
            ) : summary ? (
              <CostBreakdownChart summary={summary} />
            ) : (
              <p className="text-sm text-muted-foreground">No cost data available</p>
            )}
          </div>

          <div className="rounded-xl bg-card/40 p-6">
            <div className="mb-4 flex items-center gap-2">
              <Layers className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">By Operation</h2>
            </div>
            {loading.operations ? (
              <AnalyticsSkeleton label="operations" />
            ) : (
              <OperationTable data={operations.slice(0, 10)} />
            )}
          </div>
        </div>

        <div className="rounded-xl bg-card/40 p-6">
          <div className="mb-4 flex items-center gap-2">
            <Cpu className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-base font-medium text-foreground">Model Comparison</h2>
          </div>
          {loading.models ? (
            <AnalyticsSkeleton label="model comparison" />
          ) : (
            <ModelComparisonTable data={models} />
          )}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-xl bg-card/40 p-6">
            <div className="mb-4 flex items-center gap-2">
              <Server className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">Provider Breakdown</h2>
            </div>
            {loading.providers ? (
              <AnalyticsSkeleton label="providers" />
            ) : (
              <ProviderBreakdownChart data={providers} />
            )}
          </div>

          <div className="rounded-xl bg-card/40 p-6">
            <div className="mb-4 flex items-center gap-2">
              <Key className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-medium text-foreground">By API Key</h2>
            </div>
            {loading.apiKeys || apiKeys === undefined ? (
              <AnalyticsSkeleton label="API key usage" />
            ) : (
              <ApiKeyBreakdownTable data={apiKeyRows} apiKeyMap={apiKeyMap} />
            )}
          </div>
        </div>

        <UpstreamAccountSection
          params={filterParams}
          drilldownFilters={{
            provider: providerFilter,
            model: modelFilter,
            operation: operationFilter,
            apiKey: apiKeyFilter,
          }}
        />
      </div>
    </div>
  );
}
