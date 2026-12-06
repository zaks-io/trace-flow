import type { QueueMessageUnion, SubscriptionTier } from '@trace-flow/types';
import type { TraceDeliverySweep, TraceDeliverySweepEnv } from './trace-delivery-sweep';

export interface ProxyEnv extends TraceDeliverySweepEnv {
  REQUEST_QUEUE: Queue<QueueMessageUnion>;
  STORAGE: R2Bucket;
  API_KEYS: KVNamespace;
  USAGE_TRACKER: DurableObjectNamespace;
  TRACE_DELIVERY_SWEEP: DurableObjectNamespace<InstanceType<typeof TraceDeliverySweep>>;
  ORG_LIMITER: RateLimit;
  IP_LIMITER: RateLimit;
  CONVEX_SITE_URL: string;
  USAGE_SYNC_SECRET: string;
  ANALYTICS: AnalyticsEngineDataset;
  AXIOM_TOKEN?: string;
  AXIOM_DATASET?: string;
  AXIOM_DOMAIN?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  TRACE_DELIVERY_NAMESPACE: string;
  BODY_ENCRYPTION_ROOT_KEY: string;
  BODY_ENCRYPTION_KEY_ID?: string;
  CF_VERSION_METADATA?: { id: string };
}

export interface TracingDecision {
  record: boolean;
  reason: 'ok' | 'exceeded' | 'suspended' | 'canceled' | 'no_subscription' | 'internal_error';
  tier?: SubscriptionTier;
  periodEnd?: number;
}
