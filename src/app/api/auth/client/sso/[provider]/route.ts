import { NextResponse, type NextRequest } from 'next/server';
import { beginSsoSignIn } from '@/lib/auth/client-oauth';
import { isSsoProvider } from '@/lib/auth/oidc-claims';
import { CLIENT_OAUTH_COOKIE, sessionCookieOptions } from '@/lib/auth/session-policy';
import { nextFromBody, toSignInPage } from '@/lib/auth/sign-in-start';
import { assertSameOrigin } from '@/lib/security/origin';
import { LIMITS, hitLimits } from '@/lib/security/rate-limit';
import { ipFromHeaders } from '@/lib/request-meta';
import { log } from '@/lib/log';

/**
 * Starts client sign-in with Google or Microsoft (POST from /login): sets a short-lived
 * signed state cookie and returns the provider's sign-in URL for the page to open. See
 * src/lib/auth/sign-in-start.ts.
 */
export async function POST(request: NextRequest, ctx: { params: Promise<{ provider: string }> }) {
  if (!assertSameOrigin(request)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const { provider } = await ctx.params;
  if (!isSsoProvider(provider)) return NextResponse.json({ error: 'unavailable' }, { status: 404 });
  if (!(await hitLimits([[LIMITS.ssoStartPerIp, ipFromHeaders(request.headers)]]))) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  }
  const next = await nextFromBody(request);
  try {
    const started = beginSsoSignIn(provider, next);
    if (!started) return NextResponse.json({ error: 'unavailable' }, { status: 503 });
    const res = NextResponse.json({ url: started.url });
    res.cookies.set(CLIENT_OAUTH_COOKIE, started.cookie, { ...sessionCookieOptions, maxAge: 600 });
    return res;
  } catch (err) {
    log.error('client.sso_start_failed', { provider, reason: (err as Error).name });
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }
}

/** A plain GET never goes to Google or Microsoft: it shows the branded sign-in page. */
export function GET(request: NextRequest) {
  return toSignInPage(request, '/login');
}
