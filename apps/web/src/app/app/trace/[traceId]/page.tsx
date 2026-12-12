import TraceDetail from '@/components/traces/TraceDetail';

export default async function TraceDetailPage({
  params,
}: {
  params: Promise<{ traceId: string }>;
}) {
  const { traceId } = await params;

  return <TraceDetail traceId={traceId} />;
}
