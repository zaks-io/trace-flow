import { Coins, DollarSign, Hash, Tag, Zap } from 'lucide-react';
import { GEN_AI_COST } from '@trace-flow/otel-conventions';
import { formatCostCompact } from '@/components/shared/BarCard';
import { formatNumber } from '@/lib/format';
import { AttributeCard } from './AttributeCard';
import { readRequestCost } from './requestCost';
import { NO_HTTP_STATUS, readHttpStatus } from './requestHttpStatus';
import {
  formatRequestCacheHitRate,
  readCacheHitRate,
  readStoredNumber,
  readTotalTokens,
} from './requestUsage';

const UNAVAILABLE = 'Unavailable';

interface RequestMetricCardsProps {
  attributes: Record<string, string>;
  operation: string;
}

export function RequestMetricCards({ attributes, operation }: RequestMetricCardsProps) {
  const httpStatus = readHttpStatus(attributes);
  const tokens = readTotalTokens(attributes);
  const cache = readCacheHitRate(attributes);
  const cost = readRequestCost(attributes);
  const providerCost = readStoredNumber(attributes, GEN_AI_COST.UPSTREAM);
  const costText =
    cost.value === null
      ? (cost.status ?? UNAVAILABLE)
      : [formatCostCompact(cost.value), cost.status].filter(Boolean).join(' ');

  return (
    <>
      <AttributeCard
        icon={<Tag className="h-3.5 w-3.5" />}
        label="Operation"
        value={operation || 'unnamed'}
        note={operation ? null : 'No operation was set for this request.'}
      />
      <AttributeCard
        icon={<Hash className="h-3.5 w-3.5" />}
        label="HTTP Status"
        value={httpStatus === null ? UNAVAILABLE : String(httpStatus)}
        note={httpStatus === null ? NO_HTTP_STATUS : null}
        mono={httpStatus !== null}
      />
      <AttributeCard
        icon={<Coins className="h-3.5 w-3.5" />}
        label="Tokens"
        value={tokens.value === null ? UNAVAILABLE : formatNumber(tokens.value)}
        note={tokens.note}
        mono={tokens.value !== null}
      />
      <AttributeCard
        icon={<Zap className="h-3.5 w-3.5" />}
        label="Cache Hit Rate"
        value={cache.value === null ? UNAVAILABLE : formatRequestCacheHitRate(cache.value)}
        note={cache.note}
        mono={cache.value !== null}
      />
      <AttributeCard
        icon={<DollarSign className="h-3.5 w-3.5" />}
        label="Cost Estimate"
        value={costText}
        note={cost.note}
        mono={cost.value !== null}
      />
      {providerCost !== null && (
        <AttributeCard
          icon={<DollarSign className="h-3.5 w-3.5" />}
          label="Provider Reported Cost"
          value={formatCostCompact(providerCost)}
          mono
        />
      )}
    </>
  );
}
