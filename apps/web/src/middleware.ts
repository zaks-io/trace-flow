import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { applySecurityHeaders } from '@trace-flow/utils';
import { API_CATALOG_PATH } from '@/lib/api-catalog';
import { auth0 } from '@/lib/auth0';
import { clearAuthCookies } from '@/lib/auth-cookies';
import { buildCsp, buildSentryReportUri, CSP_HEADER_NAME, readOrigin } from '@/lib/csp';
import { isConvexTokenUsable } from '@/lib/convex-token';
import { readDocMarkdown } from '@/lib/docs';
import {
  readServerOnboardingEnv,
  resolveOnboardingEndpoints,
  rewriteGatewayDocForDeployment,
} from '@/lib/onboarding-endpoints';

const CLEAR_BROWSER_STORAGE_HEADER = 'Clear-Site-Data';

const GATEWAY_MARKDOWN_SLUGS: Record<string, string> = {
  '/agents.md': 'agents',
  '/docs/quick-start.md': 'quick-start',
  '/docs/sdk-reference.md': 'sdk-reference',
  '/docs/opentelemetry.md': 'opentelemetry',
};

function applyResponseSecurityHeaders(response: NextResponse, csp: string): void {
  applySecurityHeaders(response.headers);
  response.headers.set(CSP_HEADER_NAME, csp);
}

function clearBrowserStorage(response: NextResponse): void {
  response.headers.set(CLEAR_BROWSER_STORAGE_HEADER, '"storage"');
}

function redirectToLogin(request: NextRequest, csp: string): NextResponse {
  const loginUrl = new URL('/auth/login', request.url);
  loginUrl.searchParams.set('returnTo', `${request.nextUrl.pathname}${request.nextUrl.search}`);
  const response = NextResponse.redirect(loginUrl);
  clearAuthCookies(request, response);
  clearBrowserStorage(response);
  applyResponseSecurityHeaders(response, csp);
  return response;
}

function decodePathname(pathname: string): string {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

export async function middleware(request: NextRequest) {
  const pathname = decodePathname(request.nextUrl.pathname);

  const nonce = btoa(crypto.randomUUID());
  const reportUri = buildSentryReportUri(process.env.NEXT_PUBLIC_SENTRY_DSN);
  const csp = buildCsp(nonce, process.env.NODE_ENV === 'development', reportUri, [
    readOrigin(process.env.NEXT_PUBLIC_PIPES_API_URL) ?? '',
    readOrigin(process.env.NEXT_PUBLIC_RAW_API_URL) ?? '',
    readOrigin(process.env.NEXT_PUBLIC_API_URL) ?? '',
  ]);

  // Mutate the request Headers so downstream Server Components can read the
  // nonce via `headers().get('x-nonce')` and apply it to inline scripts.
  request.headers.set('x-nonce', nonce);

  const isPublicMachineReadablePath =
    pathname === '/llms.txt' ||
    pathname === '/agents.md' ||
    pathname === '/auth.md' ||
    pathname === API_CATALOG_PATH ||
    pathname === '/.well-known/oauth-protected-resource' ||
    pathname === '/.well-known/mcp/server-card.json' ||
    pathname === '/.well-known/ai-catalog.json' ||
    pathname.startsWith('/.well-known/agent-skills/') ||
    (pathname.startsWith('/docs/') && pathname.endsWith('.md'));

  if (isPublicMachineReadablePath) {
    const gatewayDocSlug = GATEWAY_MARKDOWN_SLUGS[pathname];
    if (gatewayDocSlug && (request.method === 'GET' || request.method === 'HEAD')) {
      const endpoints = resolveOnboardingEndpoints(readServerOnboardingEnv());
      if (!endpoints.isHostedProduction) {
        const raw = readDocMarkdown(gatewayDocSlug);
        if (raw) {
          const rewritten = rewriteGatewayDocForDeployment(raw, endpoints);
          const response = new NextResponse(request.method === 'HEAD' ? null : rewritten, {
            status: 200,
            headers: {
              'Content-Type': 'text/markdown; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
          applyResponseSecurityHeaders(response, csp);
          return response;
        }
      }
    }

    const response = NextResponse.next();
    applyResponseSecurityHeaders(response, csp);
    return response;
  }

  try {
    const response = await auth0.middleware(request);

    if (pathname === '/') {
      const session = await auth0.getSession(request).catch(() => null);
      if (session) {
        const redirect = NextResponse.redirect(new URL('/app', request.url));
        for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
        applyResponseSecurityHeaders(redirect, csp);
        return redirect;
      }
    }

    if (pathname === '/auth/logout') clearBrowserStorage(response);

    // Proactively refresh for protected routes to persist rotated refresh tokens.
    // Server Components cannot set cookies - middleware must do this.
    const shouldTouchTokens = pathname.startsWith('/app');

    if (shouldTouchTokens) {
      const session = await auth0.getSession(request);
      if (!isConvexTokenUsable(session?.tokenSet?.idToken)) {
        return redirectToLogin(request, csp);
      }
      await auth0.getAccessToken(request, response).catch(() => undefined);
    }

    applyResponseSecurityHeaders(response, csp);
    return response;
  } catch {
    // Auth route error recovery: throw → clear cookies → /auth/login?cleared=1
    // If login still throws with cleared flag, bail to static /auth/error page.
    if (pathname.startsWith('/auth/')) {
      // /auth/error is a static page — bypass auth entirely if it somehow throws
      if (pathname === '/auth/error') {
        const response = NextResponse.next();
        clearBrowserStorage(response);
        applyResponseSecurityHeaders(response, csp);
        return response;
      }
      // Guard against infinite loops if /auth/login itself keeps throwing
      if (request.nextUrl.searchParams.has('cleared')) {
        const response = NextResponse.redirect(new URL('/auth/error', request.url));
        clearBrowserStorage(response);
        applyResponseSecurityHeaders(response, csp);
        return response;
      }
      const loginUrl = new URL('/auth/login', request.url);
      loginUrl.searchParams.set('cleared', '1');
      const response = NextResponse.redirect(loginUrl);
      clearAuthCookies(request, response);
      clearBrowserStorage(response);
      applyResponseSecurityHeaders(response, csp);
      return response;
    }

    // Auth0 SDK throws on expired/invalid JWTs instead of treating as "no session"
    // Redirect to login with returnTo for seamless re-authentication
    // See: https://github.com/auth0/nextjs-auth0/issues/2081
    return redirectToLogin(request, csp);
  }
}

export const config = {
  matcher: [
    // Skip static files and images
    '/((?!_next/static|_next/image|favicon.ico|favicon.svg|logo.svg|robots.txt|sitemap.xml|.well-known/security.txt).*)',
  ],
};
