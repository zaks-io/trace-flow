import type { runtimeWorkerConfigs } from '../scan/wrangler-config';

interface RuntimeElement {
  id: string;
  kind: string;
  title: string;
}
interface DeploymentInstance {
  element: RuntimeElement;
  title: string;
}

type EdgeKind = 'produce' | 'consume' | 'dead-letter' | 'service' | 'bucket' | 'kv';

function edge(kind: EdgeKind, source: string, target: string) {
  return `${kind}: ${source} -> ${target}`;
}

export function wranglerRuntimeEdges(configs: ReturnType<typeof runtimeWorkerConfigs>): string[] {
  const edges = new Set<string>();
  for (const { name, section } of configs) {
    for (const { queue } of section.queues?.producers ?? [])
      edges.add(edge('produce', name, queue));
    for (const { queue, dead_letter_queue } of section.queues?.consumers ?? []) {
      edges.add(edge('consume', queue, name));
      if (dead_letter_queue) edges.add(edge('dead-letter', queue, dead_letter_queue));
    }
    for (const { service, entrypoint } of section.services ?? [])
      edges.add(edge('service', name, `${service}/${entrypoint ?? 'default'}`));
    for (const { bucket_name } of section.r2_buckets ?? [])
      edges.add(edge('bucket', name, bucket_name));
    for (const { binding } of section.kv_namespaces ?? []) edges.add(edge('kv', name, binding));
  }
  return [...edges].sort();
}

export function modelRuntimeEdges(
  instances: DeploymentInstance[],
  relationships: { source: RuntimeElement; target: RuntimeElement; kind: string | null }[],
): string[] {
  const deployments = new Map(instances.map((instance) => [instance.element.id, instance]));
  const owner = (element: RuntimeElement) =>
    deployments.get(element.id.split('.').slice(0, 2).join('.'));
  const edges = new Set<string>();
  for (const relationship of relationships) {
    const source = owner(relationship.source);
    const target = owner(relationship.target);
    if (!source || !target || source === target) continue;
    const worker = (element: RuntimeElement) => ['worker', 'webapp'].includes(element.kind);
    if (worker(source.element) && worker(target.element) && relationship.kind === 'rpc') {
      const entrypoint =
        target.element.id === relationship.target.id
          ? 'default'
          : relationship.target.title.replace(/ entrypoint$/, '');
      edges.add(edge('service', source.title, `${target.title}/${entrypoint}`));
    } else if (target.element.kind === 'queue' && worker(source.element)) {
      edges.add(edge('produce', source.title, target.title));
    } else if (source.element.kind === 'queue' && worker(target.element)) {
      edges.add(edge('consume', source.title, target.title));
    } else if (source.element.kind === 'queue' && target.element.kind === 'queue') {
      edges.add(edge('dead-letter', source.title, target.title));
    } else if (worker(source.element) && target.element.kind === 'bucket') {
      edges.add(edge('bucket', source.title, target.title));
    } else if (worker(source.element) && target.element.kind === 'keyValue') {
      edges.add(edge('kv', source.title, target.element.title));
    }
  }
  return [...edges].sort();
}

/** Shared bindings within an environment must agree. A destination cannot belong to two environments. */
export function checkRuntimeDestinations(
  environments: Record<string, ReturnType<typeof runtimeWorkerConfigs>>,
) {
  const owners = new Map<string, string>();
  const namespaces = new Map<string, string>();
  for (const [environment, configs] of Object.entries(environments)) {
    function claim(kind: string, name: string, owner = environment) {
      const destination = `${kind}:${name}`;
      const existing = owners.get(destination);
      if (existing && existing !== owner)
        throw new Error(`${destination} shared by ${existing} and ${owner}`);
      owners.set(destination, owner);
    }
    for (const { name, section } of configs) {
      claim('worker', name);
      for (const { queue } of section.queues?.producers ?? []) claim('queue', queue);
      for (const { queue, dead_letter_queue } of section.queues?.consumers ?? []) {
        claim('queue', queue);
        if (dead_letter_queue) claim('queue', dead_letter_queue);
      }
      for (const { service } of section.services ?? []) claim('worker', service);
      for (const { bucket_name } of section.r2_buckets ?? []) claim('bucket', bucket_name);
      for (const { binding, id } of section.kv_namespaces ?? []) {
        // The preview deployer supplies two namespace IDs after checking its resource inventory.
        if (environment === 'preview' && !id && ['MODEL_PRICING', 'API_KEYS'].includes(binding))
          continue;
        if (!id) throw new Error(`Missing KV namespace for ${environment} ${binding}`);
        const owner = `${environment} ${binding}`;
        claim('kv', id, owner);
        if (namespaces.has(owner) && namespaces.get(owner) !== id)
          throw new Error(`Inconsistent namespace for ${owner}`);
        namespaces.set(owner, id);
      }
    }
  }
}
