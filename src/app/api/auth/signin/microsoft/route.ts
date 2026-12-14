import { NextResponse, type NextRequest } from 'next/server';
import { beginAdminSignIn } from '@/lib/auth/admin-oauth';
import { ADMIN_OAUTH_COOKIE, sessionCookieOptions } from '@/lib/auth/session-policy';
import { nextFromBody, toSignInPage } from '@/lib/auth/sign-in-start';
import { assertSameOrigin } from '@/lib/security/origin';
import { log } from '@/lib/log';

/**
 * Starts admin sign-in (POST from /admin/signin): sets a short-lived signed state cookie and
 * returns Microsoft's sign-in URL for the page to open. See src/lib/auth/sign-in-start.ts.
 */
export async function POST(request: NextRequest) {
  if (!assertSameOrigin(request)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const next = await nextFromBody(request);
  try {
    const { url, cookie } = await beginAdminSignIn(next);
    const res = NextResponse.json({ url });
    res.cookies.set(ADMIN_OAUTH_COOKIE, cookie, { ...sessionCookieOptions, maxAge: 600 });
    return res;
  } catch (err) {
    log.error('admin.signin_start_failed', { reason: (err as Error).name });
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }
}

/** A plain GET never goes to Microsoft: it shows the branded admin sign-in page. */
export function GET(request: NextRequest) {
  return toSignInPage(request, '/admin/signin');
}
