import { ProviderIcon } from '@/components/shared/ProviderIcon';
import { agentSourceMaker, modelMaker } from '@/components/shared/modelMaker';
import { X } from 'lucide-react';
import { PageToolbar } from '@/components/shared/PageToolbar';
import { TIME_RANGES } from '@/components/usage/types';
import { SOURCE_LABELS } from './pivot';
import type { useAgentFilters } from './useAgentFilters';
import { AGENT_SOURCES } from './types';
import { MultiFilterDropdown } from './MultiFilterDropdown';

export function AgentToolbar({
  overview,
  filters,
  modelOptions,
  repoOptions,
  repoLabelMap,
}: {
  overview: boolean;
  filters: ReturnType<typeof useAgentFilters>;
  modelOptions: string[];
  repoOptions: string[];
  repoLabelMap: Map<string, string>;
}) {
  const {
    timeRange,
    setTimeRange,
    sources,
    toggleSource,
    models,
    toggleModel,
    repos,
    toggleRepo,
    hasFilters,
    clearFilters,
  } = filters;
  const controls = (
    <div className="flex flex-wrap items-center gap-2">
      {hasFilters && (
        <button
          type="button"
          onClick={clearFilters}
          className="flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="h-3 w-3" />
          Clear filters
        </button>
      )}
      <MultiFilterDropdown
        label="Source"
        renderOptionIcon={(value) => <ProviderIcon maker={agentSourceMaker(value)} />}
        values={sources}
        options={[...AGENT_SOURCES]}
        labelMap={SOURCE_LABELS}
        onToggle={toggleSource}
        onClear={filters.clearSources}
      />
      <MultiFilterDropdown
        label="Model"
        renderOptionIcon={(value) => <ProviderIcon maker={modelMaker(value)} />}
        values={models}
        options={modelOptions}
        onToggle={toggleModel}
        onClear={filters.clearModels}
      />
      <MultiFilterDropdown
        label="Project"
        values={repos}
        options={repoOptions}
        onToggle={toggleRepo}
        onClear={filters.clearRepos}
        labelMap={repoLabelMap}
      />
      <div
        role="group"
        aria-label="Time range"
        className="flex max-w-full flex-wrap rounded-lg border border-border bg-card"
      >
        {TIME_RANGES.map((range) => (
          <button
            type="button"
            key={range.value}
            aria-pressed={timeRange === range.value}
            onClick={() => setTimeRange(range.value)}
            className={`px-2 sm:px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
              timeRange === range.value
                ? 'bg-primary/10 text-primary'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {range.label}
          </button>
        ))}
      </div>
    </div>
  );
  if (overview) return <div className="mb-4">{controls}</div>;
  return (
    <PageToolbar className="flex-wrap gap-2">
      <div className="min-w-0 flex-1 basis-60">
        <h1 className="text-sm font-medium text-foreground">Agent Analytics</h1>
        <p className="text-sm text-muted-foreground">
          Estimated cost, tokens, and activity from coding-agent transcripts.
        </p>
      </div>
      {controls}
    </PageToolbar>
  );
}
