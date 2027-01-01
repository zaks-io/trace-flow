'use client';

import { formatRequestModel } from '@/components/requests/requestModel';
import { ProviderIcon } from '@/components/shared/ProviderIcon';
import { modelMaker, providerColor } from '@/components/shared/modelMaker';

export function ModelPill({ model, provider }: { model: string; provider?: string }) {
  const maker = modelMaker(model, provider);
  const color = providerColor(maker);
  return (
    <code
      className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] leading-tight text-foreground"
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 15%, transparent)`,
        borderColor: `color-mix(in srgb, ${color} 30%, transparent)`,
      }}
    >
      <ProviderIcon maker={maker} size="sm" />
      {formatRequestModel(model, provider)}
    </code>
  );
}
