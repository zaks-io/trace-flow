type LoadedAgentData = {
  summary: unknown | null;
  timeseries: readonly unknown[];
  contextHealth: unknown | null;
  failures: readonly unknown[];
  deltas: readonly unknown[];
};

type LoadedAgentDetailData = Omit<LoadedAgentData, 'summary'>;

export function hasLoadedAgentData({
  summary,
  timeseries,
  contextHealth,
  failures,
  deltas,
}: LoadedAgentData) {
  return (
    summary != null || hasLoadedAgentDetailData({ timeseries, contextHealth, failures, deltas })
  );
}

export function hasLoadedAgentDetailData({
  timeseries,
  contextHealth,
  failures,
  deltas,
}: LoadedAgentDetailData) {
  return timeseries.length > 0 || contextHealth != null || failures.length > 0 || deltas.length > 0;
}

export function shouldShowAgentEmptyState({
  isEmpty,
  hasError,
  hasLoadedData,
  hasLoadedDetailData,
}: {
  isEmpty: boolean;
  hasError: unknown;
  hasLoadedData: boolean;
  hasLoadedDetailData: boolean;
}) {
  return isEmpty && !hasLoadedDetailData && !(hasError && hasLoadedData);
}

/** A pending panel never hides ready panels. Only settle a page-wide empty or error state
 * once all queries that could show activity have finished. */
export function resolveAgentMainView({
  isLoading,
  hasError,
  hasAnyLoadedData,
  shouldShowEmptyState,
}: {
  isLoading: boolean;
  hasError: boolean;
  hasAnyLoadedData: boolean;
  shouldShowEmptyState: boolean;
}) {
  if (isLoading) return 'grid';
  if (hasError && !hasAnyLoadedData) return 'error';
  if (shouldShowEmptyState) return 'empty';
  return 'grid';
}
