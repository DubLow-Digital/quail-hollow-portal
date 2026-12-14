import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { safeNextPath } from './routes';

/**
 * Shared by the endpoints that start Google or Microsoft sign-in.
 *
 * Sign-in starts only with a POST from the portal's own sign-in page (same-origin, see
 * assertSameOrigin): the endpoint sets a short-lived signed state cookie and returns the
 * provider's URL as JSON, and the page then opens it. A plain GET to a start endpoint (a
 * crawler, a scanner, an old bookmark) is sent to the branded sign-in page instead, so no
 * public, crawlable portal URL ever bounces straight to a Microsoft or Google login.
 */

/** The `next` path from a JSON body like `{ "next": "/request/..." }`, when it is safe. */
export async function nextFromBody(request: Request): Promise<string | null> {
  try {
    const body: unknown = await request.json();
    if (body && typeof body === 'object' && 'next' in body) {
      const next = (body as { next?: unknown }).next;
      return typeof next === 'string' ? safeNextPath(next) : null;
    }
  } catch {
    // No body, or not JSON: no `next`.
  }
  return null;
}

/** A GET to a start endpoint: go to the branded sign-in page, keeping a safe `next`. */
export function toSignInPage(request: NextRequest, page: '/login' | '/admin/signin') {
  const url = new URL(page, request.url);
  const next = safeNextPath(request.nextUrl.searchParams.get('next'));
  if (next) url.searchParams.set('next', next);
  return NextResponse.redirect(url, 303);
}
