'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  Bot,
  BookOpen,
  CheckCircle2,
  ExternalLink,
  Loader2,
  PlayCircle,
  RefreshCw,
} from 'lucide-react';
import { CopyCodeButton } from '@/components/docs/CopyCodeButton';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatApiKeyPrefix } from '@/hooks/useDefaultApiKey.shared';
import { ApiKeyQuickStart } from './ApiKeyQuickStart';
import { useOnboardingEndpoints } from './OnboardingEndpointsContext';
import { buildAgentPrompt, buildSampleRequestSnippet } from './onboardingSnippets';

type GettingStartedProps = {
  apiKey: string | null;
  existingKeyPrefix?: string | null;
  isPreparingApiKey: boolean;
  apiKeyError: string | null;
  isWaitingForFirstTrace: boolean;
  hasFirstTraceError?: boolean;
  onCheckFirstTrace?: () => void;
};

function ActionCard({
  step,
  icon,
  title,
  description,
  code,
  href,
  hrefLabel,
}: {
  step: string;
  icon: ReactNode;
  title: string;
  description: string;
  code: string;
  href?: string;
  hrefLabel?: string;
}) {
  return (
    <Card className="border-border/60 bg-card/70">
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-primary">
            {icon}
            <span className="text-xs font-medium uppercase tracking-[0.2em]">{step}</span>
          </div>
          <CopyCodeButton code={code} />
        </div>
        <CardTitle className="text-lg">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <pre className="overflow-x-auto rounded-lg bg-background/80 p-4 text-xs text-foreground">
          <code>{code}</code>
        </pre>
        {href && hrefLabel ? (
          <Button asChild variant="outline">
            <Link href={href}>
              <span>{hrefLabel}</span>
              <ExternalLink className="h-4 w-4" />
            </Link>
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function GettingStarted({
  apiKey,
  existingKeyPrefix = null,
  isPreparingApiKey,
  apiKeyError,
  isWaitingForFirstTrace,
  hasFirstTraceError = false,
  onCheckFirstTrace,
}: GettingStartedProps) {
  const endpoints = useOnboardingEndpoints();
  const agentPrompt = buildAgentPrompt(endpoints);
  const sampleRequestSnippet = buildSampleRequestSnippet(endpoints);

  let statusMessage: string | null = null;
  if (isPreparingApiKey) {
    statusMessage = 'Generating a default API key for this workspace.';
  } else if (apiKeyError) {
    statusMessage = `We could not create the default key automatically: ${apiKeyError}`;
  } else if (apiKey) {
    statusMessage = 'Copy this once, add it to your local env, and your agent can handle the rest.';
  }

  return (
    <div className="animate-fade-in space-y-8">
      <section className="rounded-2xl border border-primary/20 bg-linear-to-br from-primary/10 via-card to-card p-8">
        <div className="flex flex-wrap items-start justify-between gap-6">
          <div className="max-w-2xl space-y-4">
            <div className="inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/10 px-3 py-1 text-xs font-medium uppercase tracking-[0.2em] text-primary">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Getting Started
            </div>
            <div className="space-y-2">
              <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
                Trace your first API request.
              </h1>
              <p className="max-w-xl text-sm text-muted-foreground sm:text-base">
                Trace Flow is ready when your first real request is ready. We generated a default
                API key for you, and the rest of the flow is just env vars, an agent prompt, and one
                traced request.
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-border/60 bg-background/70 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">What happens next</p>
            <ol className="mt-2 space-y-1.5">
              <li>1. Copy your Trace Flow API key.</li>
              <li>
                2. Add <code>TRACE_FLOW_API_KEY</code> to your local env.
              </li>
              <li>
                3. Hand <code>/agents.md</code> to your coding agent.
              </li>
              <li>4. Run one traced request and watch this page switch to analytics.</li>
            </ol>
          </div>
        </div>
      </section>

      {!endpoints.isHostedProduction ? (
        <div className="rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm text-foreground">
          {endpoints.gatewayUrl ? (
            <>
              Non-production environment: send test requests to{' '}
              <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-xs">
                {endpoints.gatewayUrl}
              </code>{' '}
              instead of hosted production.
            </>
          ) : (
            <>
              Non-production environment without a configured gateway origin. Set{' '}
              <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-xs">
                NEXT_PUBLIC_GATEWAY_URL
              </code>{' '}
              on this web app or export{' '}
              <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-xs">
                TRACE_FLOW_GATEWAY_URL
              </code>{' '}
              before running snippets so keys are not sent to hosted production.
            </>
          )}
        </div>
      ) : null}

      {!apiKey && existingKeyPrefix ? (
        <Card className="border-primary/20 bg-card/80">
          <CardHeader>
            <CardTitle>Your API key is ready</CardTitle>
            <CardDescription>
              Your default key (<code>{formatApiKeyPrefix(existingKeyPrefix)}</code>) was shown once
              when created. If you did not save it, create a new key in API key management.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline">
              <Link href="/app/api-keys">Manage API keys</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <ApiKeyQuickStart apiKey={apiKey} statusMessage={statusMessage} />
      )}

      <div className="grid gap-6 xl:grid-cols-2">
        <ActionCard
          step="Step 2"
          icon={<Bot className="h-4 w-4" />}
          title="Hand off setup to your coding agent"
          description="Copy this prompt into Cursor, Claude Code, or another coding agent. It tells the agent exactly where to fetch the Trace Flow instructions."
          code={agentPrompt}
          href="/agents.md"
          hrefLabel="Open agents.md"
        />

        <ActionCard
          step="Step 3"
          icon={<PlayCircle className="h-4 w-4" />}
          title="Send one traced request"
          description="Install ai and @ai-sdk/openai on Node 24+, save this as first-trace.mjs, and run node first-trace.mjs (or node --env-file=.env.local first-trace.mjs)."
          code={sampleRequestSnippet}
          href="/docs/quick-start"
          hrefLabel="Open quick start"
        />
      </div>

      <Card className="border-border/60 bg-card/70">
        <CardHeader>
          <div className="flex items-center gap-2 text-primary">
            <BookOpen className="h-4 w-4" />
            <span className="text-xs font-medium uppercase tracking-[0.2em]">Step 4</span>
          </div>
          <CardTitle>Wait for the first trace</CardTitle>
          <CardDescription>
            A sparse first request can take up to about a minute to flush into analytics. Once it
            arrives, this page switches automatically to your usage dashboard.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-4">
          {hasFirstTraceError ? (
            <div role="alert" className="flex items-start gap-3 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Could not check for your first trace right now. Try checking again, or inspect{' '}
                <Link href="/app/requests" className="underline underline-offset-4">
                  Requests
                </Link>{' '}
                or{' '}
                <Link href="/app/traces" className="underline underline-offset-4">
                  Traces
                </Link>{' '}
                directly.
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-3 text-sm text-muted-foreground">
              <Loader2
                className={`h-4 w-4 shrink-0 ${isWaitingForFirstTrace ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>
                {isWaitingForFirstTrace
                  ? 'Checking for your first traced request...'
                  : 'No trace received yet. Send a request or check again after about a minute.'}
              </span>
            </div>
          )}
          <div className="flex flex-wrap gap-3">
            {onCheckFirstTrace ? (
              <Button
                type="button"
                variant="outline"
                onClick={onCheckFirstTrace}
                disabled={isWaitingForFirstTrace}
              >
                <RefreshCw
                  className={`h-4 w-4 ${isWaitingForFirstTrace ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Check again</span>
              </Button>
            ) : null}
            <Button asChild variant="outline">
              <Link href="/docs">
                <span>Read docs</span>
                <ExternalLink className="h-4 w-4" />
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href="/app/api-keys">Manage API keys</Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
