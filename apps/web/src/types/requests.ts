import type { TraceSpanRow } from '@trace-flow/spans';

export type RequestRow = Pick<
  TraceSpanRow,
  | 'Timestamp'
  | 'TraceId'
  | 'SpanId'
  | 'SpanName'
  | 'ServiceName'
  | 'Duration'
  | 'StatusCode'
  | 'SpanAttributes'
  | 'AccountKey'
> & {
  ReceivedAt: number;
  BaggageOperation: string;
};
