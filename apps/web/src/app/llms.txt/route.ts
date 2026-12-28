import { getDocMarkdownPath, getDocs } from '@/lib/docs';
import {
  readServerOnboardingEnv,
  resolveOnboardingEndpoints,
  type OnboardingEndpoints,
} from '@/lib/onboarding-endpoints';

function buildLlmsTxt(siteUrl: string, endpoints: OnboardingEndpoints) {
  const docs = getDocs();

  const docLinks = docs
    .map((doc) => {
      const markdownUrl = `${siteUrl}${getDocMarkdownPath(doc.slug)}`;
      return `- [${doc.title}](${markdownUrl}): ${doc.description}`;
    })
    .join('\n');

  const deploymentNotice = endpoints.isHostedProduction
    ? ''
    : endpoints.gatewayUrl
      ? `\nNon-production deployment: use gateway \`${endpoints.gatewayUrl}\` instead of \`https://gateway.trace-flow.dev\` so keys and test traffic stay on this deployment.\n`
      : '\nNon-production deployment: set `TRACE_FLOW_GATEWAY_URL` to this deployment gateway origin instead of sending keys or traffic to `https://gateway.trace-flow.dev`.\n';

  return `# Trace Flow

> Trace Flow captures model API and coding-agent analytics so you can track costs and performance over time.
${deploymentNotice}
The hosted service requires an account with access. Coding-agent analytics is available in private alpha.
For your own deployment, see /docs/quick-start#self-hosted-deployments.

Use this file as your starting point. Fetch only the linked documentation you need for the current task.
For model API integration, read /agents.md first, then fetch /docs/quick-start.md for env vars and the first traced request.
For local Claude Code, Codex CLI, Cursor, Antigravity, or Muse Code analytics, fetch /docs/collector.md.

## Core Documentation

${docLinks}

## Agent Bootstrap

- [Agent Bootstrap Markdown](${siteUrl}/agents.md): Canonical instructions for AI assistants

## Optional

- [Documentation Index](${siteUrl}/docs): Human-friendly docs landing page
`;
}

export async function GET(request: Request) {
  const endpoints = resolveOnboardingEndpoints(readServerOnboardingEnv());
  const siteUrl = endpoints.siteUrl ?? new URL(request.url).origin;

  return new Response(buildLlmsTxt(siteUrl, endpoints), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': endpoints.isHostedProduction
        ? 'public, max-age=300, s-maxage=300'
        : 'no-store',
    },
  });
}
