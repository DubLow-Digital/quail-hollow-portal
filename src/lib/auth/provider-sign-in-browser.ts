/**
 * Browser side of Google or Microsoft sign-in: a same-origin POST to the portal's start
 * endpoint, then the browser opens the sign-in URL it returns. Sign-in is never started by
 * a plain link, so there is no public portal URL that bounces straight to a provider.
 * The navigation is done by script, so the CSP `form-action 'self'` rule still holds.
 */
export type ProviderStartResult = { ok: true } | { ok: false; error: string };

export async function startProviderSignIn(
  path: string,
  next: string | null,
): Promise<ProviderStartResult> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next ? { next } : {}),
    });
  } catch {
    return { ok: false, error: 'network' };
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // empty body
  }
  const url = typeof body.url === 'string' ? body.url : null;
  if (res.ok && url && /^https?:\/\//i.test(url)) {
    window.location.assign(url);
    return { ok: true };
  }
  return { ok: false, error: typeof body.error === 'string' ? body.error : 'unavailable' };
}

/** Plain-language message for a failed start. */
export function providerStartMessage(error: string): string {
  if (error === 'rate_limited')
    return 'Too many attempts. Please wait a few minutes and try again.';
  if (error === 'network')
    return 'We could not reach the portal. Check your connection and try again.';
  return 'That sign-in option is not available right now. Please use another way to sign in.';
}
