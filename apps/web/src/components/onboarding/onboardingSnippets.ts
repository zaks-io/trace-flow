import type { OnboardingEndpoints } from '@/lib/onboarding-endpoints';

const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

export function buildShellExportSnippet(
  apiKey: string | null,
  endpoints: OnboardingEndpoints,
): string {
  if (!apiKey) return 'Generating your default API key...';

  const lines = [
    `export TRACE_FLOW_API_KEY="${apiKey}"`,
    '# export OPENAI_API_KEY="your-openai-key" # set if not already in your shell',
    `export OPENAI_MODEL="\${OPENAI_MODEL:-${DEFAULT_OPENAI_MODEL}}"`,
  ];

  if (!endpoints.isHostedProduction) {
    const gatewayValue = endpoints.gatewayUrl ?? 'your-deployment-gateway-url';
    lines.push(`export TRACE_FLOW_GATEWAY_URL="${gatewayValue}"`);
  }

  return lines.join('\n');
}

export function buildEnvFileSnippet(apiKey: string | null, endpoints: OnboardingEndpoints): string {
  if (!apiKey) return 'TRACE_FLOW_API_KEY=...';

  const lines = [
    `TRACE_FLOW_API_KEY=${apiKey}`,
    'OPENAI_API_KEY=your-openai-key',
    `OPENAI_MODEL=${DEFAULT_OPENAI_MODEL}`,
  ];

  if (!endpoints.isHostedProduction) {
    const gatewayValue = endpoints.gatewayUrl ?? 'your-deployment-gateway-url';
    lines.push(`TRACE_FLOW_GATEWAY_URL=${gatewayValue}`);
  }

  return lines.join('\n');
}

export function buildAgentPrompt(endpoints: OnboardingEndpoints): string {
  if (endpoints.isHostedProduction && endpoints.siteUrl && endpoints.gatewayUrl) {
    return [
      'Integrate Trace Flow into this repository.',
      `Read ${endpoints.siteUrl}/agents.md and follow it exactly.`,
      'Use TRACE_FLOW_API_KEY from the project environment or local env files.',
      `Set the provider base URL to ${endpoints.gatewayUrl}/{provider} (for example, ${endpoints.gatewayUrl}/openai/v1) and keep the upstream provider API key configured normally.`,
      'After the integration is in place, run one traced request with a synthetic prompt and confirm the first trace appears in the dashboard.',
    ].join('\n');
  }

  const agentsTarget = endpoints.siteUrl
    ? `${endpoints.siteUrl}/agents.md`
    : '/agents.md on this Trace Flow host';

  if (endpoints.gatewayUrl) {
    return [
      'Integrate Trace Flow into this repository for this non-production Trace Flow deployment.',
      `Read ${agentsTarget} and follow it, overriding the hosted gateway URL.`,
      'Use TRACE_FLOW_API_KEY from the project environment or local env files.',
      `Set the provider base URL to ${endpoints.gatewayUrl}/{provider} (for example, ${endpoints.gatewayUrl}/openai/v1) and do not send requests or keys to the hosted production gateway.`,
      'Keep the upstream provider API key configured normally.',
      'After the integration is in place, run one traced request with a synthetic prompt and confirm the first trace appears in this dashboard.',
    ].join('\n');
  }

  return [
    'Integrate Trace Flow into this repository for this non-production Trace Flow deployment.',
    `Read ${agentsTarget} and follow it, overriding the hosted gateway URL.`,
    'Use TRACE_FLOW_API_KEY and TRACE_FLOW_GATEWAY_URL from the project environment or local env files.',
    "Confirm this deployment's gateway base URL before sending traffic, and do not send requests or keys to the hosted production gateway.",
    'Keep the upstream provider API key configured normally.',
    'After the integration is in place, run one traced request with a synthetic prompt and confirm the first trace appears in this dashboard.',
  ].join('\n');
}

export function buildSampleRequestSnippet(endpoints: OnboardingEndpoints): string {
  const gatewayLine = endpoints.isHostedProduction
    ? [
        'const gatewayUrl = (',
        `  process.env.TRACE_FLOW_GATEWAY_URL?.trim() || '${endpoints.gatewayUrl}'`,
        ").replace(/\\/+$/, '');",
      ]
    : endpoints.gatewayUrl
      ? [`const gatewayUrl = '${endpoints.gatewayUrl}';`]
      : ["const gatewayUrl = requireEnv('TRACE_FLOW_GATEWAY_URL').replace(/\\/+$/, '');"];

  return [
    '// Save as first-trace.mjs and run: node first-trace.mjs',
    "import { createOpenAI } from '@ai-sdk/openai';",
    "import { generateText } from 'ai';",
    '',
    'function requireEnv(name) {',
    '  const value = process.env[name]?.trim();',
    '  if (!value) throw new Error(`Missing required environment variable: ${name}`);',
    '  return value;',
    '}',
    '',
    ...gatewayLine,
    '',
    'const openai = createOpenAI({',
    '  baseURL: `${gatewayUrl}/openai/v1`,',
    "  apiKey: requireEnv('OPENAI_API_KEY'),",
    '  headers: {',
    "    'X-Trace-Flow-Api-Key': requireEnv('TRACE_FLOW_API_KEY'),",
    '  },',
    '});',
    '',
    'const result = await generateText({',
    "  model: openai(requireEnv('OPENAI_MODEL')),",
    "  prompt: 'Say hello from Trace Flow in one short sentence.',",
    '});',
    '',
    'console.log(result.text);',
  ].join('\n');
}
