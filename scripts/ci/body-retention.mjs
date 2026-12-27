const EXPIRING_BODY_PREFIX = 'bodies-30d/';
// Unlimited-tier Body Objects and pending deliveries have no age limit.
const PERMANENT_PREFIXES = {
  'bodies/': 'permanent bodies',
  'trace-deliveries/': 'pending trace deliveries',
};

export function bodyRetentionRules(rules, { ensureBodyExpiration = false } = {}) {
  if (!Array.isArray(rules)) throw new Error('R2 lifecycle response is missing rules');
  const next = structuredClone(rules);
  let managed = next.find((rule) => rule.id === 'auto-expire-30d');
  if (ensureBodyExpiration && !managed) {
    managed = { id: 'auto-expire-30d', conditions: { prefix: EXPIRING_BODY_PREFIX } };
    next.push(managed);
  }
  if (managed) {
    if (!['', 'bodies/', EXPIRING_BODY_PREFIX].includes(managed.conditions?.prefix)) {
      throw new Error('Unexpected scope for the managed body retention rule');
    }
    managed.conditions = { ...managed.conditions, prefix: EXPIRING_BODY_PREFIX };
    if (ensureBodyExpiration) {
      managed.enabled = true;
      managed.deleteObjectsTransition = { condition: { type: 'Age', maxAge: 30 * 86_400 } };
    }
  }
  for (const rule of next) {
    if (rule.actions) throw new Error(`Unsupported legacy lifecycle actions: ${rule.id}`);
    if (!rule.enabled || !rule.deleteObjectsTransition) continue;
    const prefix = rule.conditions?.prefix;
    if (typeof prefix !== 'string') throw new Error(`Missing lifecycle prefix: ${rule.id}`);
    for (const [permanent, contents] of Object.entries(PERMANENT_PREFIXES)) {
      if (permanent.startsWith(prefix) || prefix.startsWith(permanent)) {
        throw new Error(`Lifecycle rule ${rule.id} would delete ${contents}`);
      }
    }
  }
  return next;
}

export function agentDeliveryRetentionRules(rules) {
  if (!Array.isArray(rules)) throw new Error('R2 lifecycle response is missing rules');
  const managedIds = new Set(['expire-agent-deliveries-4d', 'expire-agent-delivery-rows-4d']);
  const next = structuredClone(rules).filter((rule) => !managedIds.has(rule.id));
  for (const rule of next) {
    if (rule.actions) throw new Error(`Unsupported legacy lifecycle actions: ${rule.id}`);
    if (rule.enabled && rule.deleteObjectsTransition) {
      throw new Error(`Unexpected deletion policy in the agent delivery bucket: ${rule.id}`);
    }
  }
  for (const prefix of ['agent-deliveries/', 'agent-delivery-rows/']) {
    next.push({
      id:
        prefix === 'agent-deliveries/'
          ? 'expire-agent-deliveries-4d'
          : 'expire-agent-delivery-rows-4d',
      enabled: true,
      conditions: { prefix },
      deleteObjectsTransition: { condition: { type: 'Age', maxAge: 4 * 24 * 60 * 60 } },
    });
  }
  return next;
}
