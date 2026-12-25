import { Server } from 'lucide-react';
import { CLI_PROXY, GEN_AI } from '@trace-flow/otel-conventions';
import { formatRequestModel } from '@/components/requests/requestModel';
import { AttributeCard } from './AttributeCard';

/** Requested, alias and resolved names stay separate; one never fills in for another. */
export function RequestModelCards({ attributes }: { attributes: Record<string, string> }) {
  const provider = attributes[GEN_AI.SYSTEM];
  const requested = attributes[GEN_AI.REQUEST_MODEL];
  const alias = attributes[CLI_PROXY.REQUEST_MODEL_ALIAS];
  const resolved = attributes[GEN_AI.RESPONSE_MODEL];
  const icon = <Server className="h-3.5 w-3.5" />;

  return (
    <>
      <AttributeCard
        icon={icon}
        label={resolved || alias ? 'Requested Model' : 'Model'}
        value={requested ? formatRequestModel(requested, provider) : 'Unavailable'}
        note={requested ? null : 'No requested model was recorded.'}
        mono={Boolean(requested)}
      />
      {alias && <AttributeCard icon={icon} label="Model Alias" value={alias} mono />}
      {resolved && (
        <AttributeCard
          icon={icon}
          label="Resolved Model"
          value={formatRequestModel(resolved, provider)}
          mono
        />
      )}
    </>
  );
}
