import { useMemo } from 'react';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { snapToMinute } from '@/lib/tinybird';
import { timeseriesGranularity } from './timeseriesGranularity';
import {
  TIME_RANGES,
  type TimeRange,
  type SummaryRow,
  type TimeseriesRow,
  type ModelRow,
  type ProviderRow,
  type OperationLeaderboardRow,
  type ApiKeyRow,
  type CostForecastRow,
  type RequestStatsRow,
  type CostTailRiskRow,
  type TokenRatioDriftRow,
} from './types';

const OPERATIONS_LIMIT = 100;
const TAIL_RISK_LIMIT = 25;
const TOKEN_RATIO_LIMIT = 25;
const EMPTY_ROWS: never[] = [];

export interface UsageFilterValues {
  providerFilter: string;
  modelFilter: string;
  operationFilter: string;
  apiKeyFilter: string;
}

export interface UseUsageDataParams extends UsageFilterValues {
  timeRange: TimeRange;
}

export interface UsageTimeWindowNs {
  startTimeNs: number;
  endTimeNs: number;
  prevStartTimeNs: number;
  prevEndTimeNs: number;
}

export type UsageWindowParams = Record<string, string | number>;
export type UsageForecastParams = Record<string, string>;

export interface UsageWindowQueryParams {
  filterParams: UsageWindowParams;
  prevFilterParams: UsageWindowParams;
  operationsParams: UsageWindowParams;
  tailRiskParams: UsageWindowParams;
  tokenRatioParams: UsageWindowParams;
}

export function buildUsageTimeWindowNs(timeRange: TimeRange): UsageTimeWindowNs {
  const range = TIME_RANGES.find((r) => r.value === timeRange);
  const nowMs = Date.now();

  if (range?.getRange) {
    const { start, end, prevStart, prevEnd } = range.getRange();
    return {
      startTimeNs: snapToMinute(start) * 1_000_000,
      endTimeNs: snapToMinute(end) * 1_000_000,
      prevStartTimeNs: snapToMinute(prevStart) * 1_000_000,
      prevEndTimeNs: snapToMinute(prevEnd) * 1_000_000,
    };
  }

  const rangeMs = range?.ms ?? 0;
  return {
    startTimeNs: snapToMinute(nowMs - rangeMs) * 1_000_000,
    endTimeNs: snapToMinute(nowMs) * 1_000_000,
    prevStartTimeNs: snapToMinute(nowMs - rangeMs * 2) * 1_000_000,
    prevEndTimeNs: snapToMinute(nowMs - rangeMs) * 1_000_000,
  };
}

export function buildUsageForecastParams({
  providerFilter,
  modelFilter,
  operationFilter,
  apiKeyFilter,
}: UsageFilterValues): UsageForecastParams {
  const params: UsageForecastParams = {};
  if (providerFilter) params.provider = providerFilter;
  if (modelFilter) params.model = modelFilter;
  if (operationFilter) params.baggage_operation = operationFilter;
  if (apiKeyFilter) params.api_key_filter = apiKeyFilter;
  return params;
}

export function buildUsageWindowQueryParams(
  timeWindow: UsageTimeWindowNs,
  sharedFilters: UsageForecastParams,
): UsageWindowQueryParams {
  const filterParams: UsageWindowParams = {
    start_time_ns: timeWindow.startTimeNs,
    end_time_ns: timeWindow.endTimeNs,
    ...sharedFilters,
  };

  const prevFilterParams: UsageWindowParams = {
    start_time_ns: timeWindow.prevStartTimeNs,
    end_time_ns: timeWindow.prevEndTimeNs,
    ...sharedFilters,
  };

  return {
    filterParams,
    prevFilterParams,
    operationsParams: {
      ...filterParams,
      limit: OPERATIONS_LIMIT,
    },
    tailRiskParams: {
      ...filterParams,
      limit: TAIL_RISK_LIMIT,
    },
    tokenRatioParams: {
      ...filterParams,
      baseline_start_time_ns: timeWindow.prevStartTimeNs,
      baseline_end_time_ns: timeWindow.prevEndTimeNs,
      limit: TOKEN_RATIO_LIMIT,
    },
  };
}

export function useUsageData({
  timeRange,
  providerFilter,
  modelFilter,
  operationFilter,
  apiKeyFilter,
}: UseUsageDataParams) {
  const timeWindow = useMemo(() => buildUsageTimeWindowNs(timeRange), [timeRange]);
  const granularity = useMemo(() => timeseriesGranularity(timeWindow, Date.now()), [timeWindow]);

  const forecastParams = useMemo(
    () =>
      buildUsageForecastParams({
        providerFilter,
        modelFilter,
        operationFilter,
        apiKeyFilter,
      }),
    [providerFilter, modelFilter, operationFilter, apiKeyFilter],
  );

  const { filterParams, prevFilterParams, operationsParams, tailRiskParams, tokenRatioParams } =
    useMemo(
      () => buildUsageWindowQueryParams(timeWindow, forecastParams),
      [timeWindow, forecastParams],
    );

  const summaryQuery = useTinybirdQuery<SummaryRow>({
    pipe: 'llm_usage_summary',
    params: filterParams,
  });

  const prevSummaryQuery = useTinybirdQuery<SummaryRow>({
    pipe: 'llm_usage_summary',
    params: prevFilterParams,
  });

  const requestStatsQuery = useTinybirdQuery<RequestStatsRow>({
    pipe: 'llm_request_stats',
    params: filterParams,
  });

  const timeseriesQuery = useTinybirdQuery<TimeseriesRow>({
    pipe: 'llm_usage_timeseries',
    params: filterParams,
  });

  const modelsQuery = useTinybirdQuery<ModelRow>({
    pipe: 'llm_usage_by_model',
    params: filterParams,
  });

  const providersQuery = useTinybirdQuery<ProviderRow>({
    pipe: 'llm_usage_by_provider',
    params: filterParams,
  });

  const operationsQuery = useTinybirdQuery<OperationLeaderboardRow>({
    pipe: 'operations_leaderboard',
    params: operationsParams,
  });

  const apiKeysQuery = useTinybirdQuery<ApiKeyRow>({
    pipe: 'llm_usage_by_api_key',
    params: filterParams,
  });

  const forecastQuery = useTinybirdQuery<CostForecastRow>({
    pipe: 'llm_cost_forecast',
    params: forecastParams,
  });

  const tailRiskQuery = useTinybirdQuery<CostTailRiskRow>({
    pipe: 'llm_cost_tail_risk',
    params: tailRiskParams,
  });

  const tokenRatioQuery = useTinybirdQuery<TokenRatioDriftRow>({
    pipe: 'llm_token_ratio_drift',
    params: tokenRatioParams,
  });

  const summary = summaryQuery.data?.data?.[0];
  const prevSummary = prevSummaryQuery.data?.data?.[0];
  const requestStats = requestStatsQuery.data?.data?.[0];
  const timeseries = timeseriesQuery.data?.data ?? EMPTY_ROWS;
  const models = modelsQuery.data?.data ?? EMPTY_ROWS;
  const providers = providersQuery.data?.data ?? EMPTY_ROWS;
  const operations = operationsQuery.data?.data ?? EMPTY_ROWS;
  const apiKeyRows = apiKeysQuery.data?.data ?? EMPTY_ROWS;
  const forecast = forecastQuery.data?.data?.[0] ?? null;
  const tailRiskRows = tailRiskQuery.data?.data ?? EMPTY_ROWS;
  const tokenRatioRows = tokenRatioQuery.data?.data ?? EMPTY_ROWS;

  const loading = {
    summary: summaryQuery.isLoading,
    prevSummary: prevSummaryQuery.isLoading,
    requestStats: requestStatsQuery.isLoading,
    timeseries: timeseriesQuery.isLoading,
    models: modelsQuery.isLoading,
    providers: providersQuery.isLoading,
    operations: operationsQuery.isLoading,
    apiKeys: apiKeysQuery.isLoading,
    forecast: forecastQuery.isLoading,
    tailRisk: tailRiskQuery.isLoading,
    tokenRatio: tokenRatioQuery.isLoading,
  };

  const hasError =
    summaryQuery.error ??
    prevSummaryQuery.error ??
    requestStatsQuery.error ??
    timeseriesQuery.error ??
    modelsQuery.error ??
    providersQuery.error ??
    operationsQuery.error ??
    apiKeysQuery.error ??
    forecastQuery.error ??
    tailRiskQuery.error ??
    tokenRatioQuery.error;

  return {
    filterParams,
    summary,
    prevSummary,
    requestStats,
    timeseries,
    granularity,
    timeseriesFailed: timeseriesQuery.error !== null && timeseriesQuery.data === null,
    models,
    providers,
    operations,
    apiKeyRows,
    forecast,
    tailRiskRows,
    tokenRatioRows,
    loading,
    hasError,
  };
}
