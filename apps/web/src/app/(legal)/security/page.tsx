import Link from 'next/link';
import type { Metadata } from 'next';
import { Section } from '../components';

export const metadata: Metadata = {
  title: 'Security',
  description:
    'How Trace Flow protects your data with encrypted body storage, pattern-based redaction, tenant-scoped access, and a body-storage opt-out.',
};

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary hover:underline"
    >
      {children}
    </a>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
      {children}
    </code>
  );
}

export default function SecurityPage() {
  return (
    <div className="space-y-8">
      <header className="space-y-3">
        <p className="font-mono text-[11px] uppercase tracking-[0.15em] text-primary/70">
          Legal &middot; Security
        </p>
        <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl">Security</h1>
        <p className="font-mono text-[11px] text-muted-foreground/50">
          Effective December 11, 2026
        </p>
      </header>

      <div className="space-y-8">
        <Section number={1} title="Overview">
          <p>
            Trace Flow proxies LLM API traffic, which means we sit on the path of some of the most
            sensitive content your application handles: prompts, completions, tool calls, and
            structured outputs. This page describes the security controls we apply to that data and
            where your responsibilities begin. It is not legal language; for that, see our{' '}
            <Link href="/privacy" className="text-primary hover:underline">
              Privacy Policy
            </Link>
            .
          </p>
          <p>
            You remain responsible for what you send through the proxy. The controls below reduce
            blast radius and stop common categories of sensitive data from being persisted, but they
            are not a substitute for treating prompt content as sensitive in your own systems. For
            the full threat profile, trust boundaries, non-goals, and architectural limits, see our{' '}
            <ExternalLink href="https://github.com/zaks-io/trace-flow/blob/main/specs/security/threat-model.md">
              Security Threat Profile
            </ExternalLink>{' '}
            and interactive{' '}
            <ExternalLink href="https://specs.trace-flow.dev/view/securityBoundaries/">
              Security Boundaries
            </ExternalLink>{' '}
            diagrams.
          </p>
        </Section>

        <Section number={2} title="Encryption at rest">
          <p>
            Request and response bodies stored in Cloudflare R2 are encrypted with{' '}
            <strong className="font-medium text-foreground">AES-256-GCM</strong>. Each organization
            gets a distinct encryption key derived with{' '}
            <strong className="font-medium text-foreground">HKDF-SHA-256</strong> from a root key
            held only in Cloudflare Worker secrets. The root key is never exposed to the dashboard,
            the database, or any logging surface.
          </p>
          <p>
            Each ciphertext is bound to its owning organization and storage location: a body cannot
            be decrypted outside the context it was written in. Rotating the root encryption key
            requires keeping the previous root available until older body objects expire or are
            re-encrypted. Sensitive control-plane fields in Convex (cost-alert webhook secrets,
            custom webhook headers, and MCP Auth0 refresh tokens) are separately encrypted at rest
            with AES-256-GCM using a Convex-only field encryption key.
          </p>
        </Section>

        <Section number={3} title="Encryption in transit">
          <p>
            Every proxy, API, and dashboard route is served over HTTPS with TLS terminated at the
            Cloudflare edge. There is no plaintext fallback. Traffic between our workers and
            downstream providers (OpenAI, Anthropic, Google, Meta, OpenRouter, Groq, and TypeSafe)
            is also HTTPS.
          </p>
        </Section>

        <Section number={4} title="PII redaction before storage">
          <p>
            Before bodies are written to R2 or enqueued for the OTel pipeline, the proxy runs
            pattern-based redaction over the persisted copy. The client&apos;s response stream is{' '}
            <strong className="font-medium text-foreground">not</strong> modified — your application
            receives the original, unredacted response. Redaction only affects what we keep.
          </p>
          <p>The current ruleset targets common categories of sensitive data, including:</p>
          <ul className="list-disc space-y-1 pl-5 marker:text-muted-foreground/30">
            <li>Email addresses and phone numbers</li>
            <li>US Social Security numbers and Luhn-valid payment card numbers</li>
            <li>IP addresses</li>
            <li>Bearer tokens and credential-like fields in structured payloads</li>
          </ul>
          <p>
            Redaction applies to request bodies, response bodies, streaming message data, structured
            input messages, response metadata, and error payloads. Pattern matching is best-effort
            and is not a substitute for keeping sensitive data out of prompts where possible. Use
            the body-storage opt-out below for requests you know contain regulated content.
          </p>
        </Section>

        <Section number={5} title="Opting out of body storage">
          <p>
            For requests that you know contain sensitive content, set the header{' '}
            <Code>X-Trace-Flow-Omit-Body: true</Code>. The proxy will omit the encrypted request and
            response body payload so no <Code>bodies/&#123;requestId&#125;</Code> object is written
            to R2. Recorded requests still write a transient delivery envelope carrying usage
            metadata (model, token counts, latency, cost, provider) and, on upstream errors,
            pattern-redacted error details so dashboards and billing continue to work.
          </p>
        </Section>

        <Section number={6} title="Coding-agent collector">
          <p>
            The collector discovers and parses supported coding-agent stores locally. A fresh
            desktop install begins paused, and no agent facts are uploaded until the user selects{' '}
            <strong className="font-medium text-foreground">Start syncing</strong>. The normal
            analytics path uploads typed facts and redacted excerpts, not raw transcripts.
          </p>
          <p>
            Collector Credentials are separate from gateway API keys. The desktop app and the CLI on
            macOS and Windows store them in the operating system keychain; the Linux CLI keeps them
            in an owner-only file in its private state directory. Agent Ingest authenticates the
            credential, enforces organization ownership, and re-redacts free-text excerpts before
            queueing facts.
          </p>
        </Section>

        <Section number={7} title="Tenant isolation">
          <p>Data is scoped to the owning organization at every layer:</p>
          <ul className="list-disc space-y-1 pl-5 marker:text-muted-foreground/30">
            <li>
              R2 encryption keys are derived per-organization. A ciphertext from one org cannot be
              decrypted under another.
            </li>
            <li>
              Convex queries and mutations enforce organization membership before returning or
              mutating data.
            </li>
            <li>
              The dashboard never receives a Tinybird JWT or R2 credentials. Convex issues a
              short-lived (5-minute) Pipe Access Grant that Pipes API exchanges with Convex for a
              60-second Tinybird JWT scoped with <Code>fixed_params.api_keys</Code> (SHA-256
              analytics identifiers), <Code>fixed_params.org_id</Code>, and{' '}
              <Code>fixed_params.retention_days</Code>. Raw body reads use a 60-second
              request-scoped Body Access Token that Raw API rechecks with Convex before decrypting
              from R2. The Tinybird admin token never leaves the Convex environment.
            </li>
          </ul>
        </Section>

        <Section number={8} title="Authentication">
          <p>
            User identity is handled by{' '}
            <strong className="font-medium text-foreground">Auth0</strong>. Sessions are managed
            through the Auth0 Next.js SDK and Convex enforces an authenticated identity on protected
            queries and mutations.
          </p>
          <p>
            Proxy ingest is authenticated with opaque API keys passed in the{' '}
            <Code>X-Trace-Flow-Api-Key</Code> header. Keys are scoped to a single organization and
            are revocable from the dashboard.
          </p>
          <p>
            The <Code>X-Trace-Flow-Api-Key</Code> header is stripped from the request before it is
            forwarded upstream. Header-based provider API keys (<Code>Authorization</Code>,{' '}
            <Code>x-api-key</Code>) pass through to authenticate with the upstream LLM provider and
            are not written to Trace Flow&apos;s application database, analytics tables, or stored
            request and response bodies. The proxy forwards query strings to the provider, removes
            query strings, fragments, and URL credentials from recorded trace URLs, and configures
            Cloudflare Workers Observability to redact query strings from Workers traces and Workers
            Logs exported to Axiom. Do not pass provider keys in URL query strings, because other
            edge logging (such as Workers Trace Events Logpush where configured), client logs, and
            network intermediaries can still capture request URLs.
          </p>
        </Section>

        <Section number={9} title="Data retention">
          <p>
            Body retention is tier-based: Hobby and Pro plans have different access windows. When
            Raw API is asked for a body that is still present in R2 past the caller&apos;s current
            retention window, it returns HTTP 410 with{' '}
            <Code>Bodies expired under current retention policy</Code>; once the underlying R2
            object is absent (such as after bucket lifecycle expiry), it returns HTTP 404.
          </p>
          <p>
            Account deletion windows and your rights to export or delete data are documented in the{' '}
            <Link href="/privacy" className="text-primary hover:underline">
              Privacy Policy
            </Link>
            .
          </p>
        </Section>

        <Section number={10} title="Sub-processors">
          <p>
            We rely on the following providers to operate the Service. Each handles a distinct slice
            of your data.
          </p>
          <ul className="list-none space-y-1.5 pl-0 text-[13px]">
            {(
              [
                [
                  'Cloudflare',
                  'Workers runtime, R2 (encrypted body storage), KV, Queues',
                  'https://www.cloudflare.com/trust-hub/',
                ],
                [
                  'Tinybird',
                  'Usage analytics and trace metrics (ClickHouse)',
                  'https://www.tinybird.co/security',
                ],
                [
                  'Convex',
                  'Application database, auth integration, JWT signing',
                  'https://www.convex.dev/security',
                ],
                [
                  'Auth0',
                  'User authentication and session management',
                  'https://auth0.com/security',
                ],
                [
                  'Sentry',
                  'Performance monitoring, error tracking, and masked website session replay',
                  'https://sentry.io/security/',
                ],
              ] as const
            ).map(([name, desc, url]) => (
              <li key={name} className="flex items-baseline gap-2">
                <span className="shrink-0 font-medium text-foreground">{name}</span>
                <span className="text-muted-foreground/30">&mdash;</span>
                <span>{desc}.</span>
                <ExternalLink href={url}>Trust</ExternalLink>
              </li>
            ))}
          </ul>
        </Section>

        <Section number={11} title="Reporting a vulnerability">
          <p>
            If you believe you have found a security issue in Trace Flow, please email{' '}
            <a href="mailto:security@trace-flow.dev" className="text-primary hover:underline">
              security@trace-flow.dev
            </a>{' '}
            with a description, reproduction steps, and any relevant request IDs. We&apos;ll
            acknowledge receipt, investigate, and keep you informed as we work toward a fix. Please
            do not publicly disclose the issue until we have had a reasonable opportunity to address
            it.
          </p>
        </Section>
      </div>
    </div>
  );
}
