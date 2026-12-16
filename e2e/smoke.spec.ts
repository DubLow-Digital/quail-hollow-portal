import { expect, test, type Page } from '@playwright/test';

function trackCspViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on('console', (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  return violations;
}

test.describe('security headers', () => {
  test('pages carry a strict nonce CSP and the required headers', async ({ page }) => {
    const res = await page.goto('/login');
    expect(res?.status()).toBe(200);
    const h = res!.headers();
    const csp = h['content-security-policy'] ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("connect-src 'self' https://example.sharepoint.com");
    expect(csp).not.toContain('unsafe-inline');
    // WebAssembly compilation for the document scanner only; JavaScript eval stays blocked.
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toMatch(/(^|\s)'unsafe-eval'/);
    expect(h['strict-transport-security']).toContain('max-age=63072000');
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['referrer-policy']).toBe('no-referrer');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['permissions-policy']).toContain('camera=(self)');
    expect(h['x-powered-by']).toBeUndefined();
  });

  test('every page load gets a fresh nonce', async ({ request }) => {
    const a = (await request.get('/login')).headers()['content-security-policy'];
    const b = (await request.get('/login')).headers()['content-security-policy'];
    expect(a).not.toEqual(b);
  });

  test('API responses are not cacheable', async ({ request }) => {
    const res = await request.post('/api/uploads/start', { data: {} });
    expect(res.headers()['cache-control']).toContain('no-store');
  });
});

test.describe('public pages render without CSP violations', () => {
  for (const path of ['/login', '/admin/signin', '/continue']) {
    test(path, async ({ page }) => {
      const violations = trackCspViolations(page);
      await page.goto(path, { waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(violations).toEqual([]);
      // No horizontal scrolling on phones.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

test('a "continue on your phone" link without a code explains itself', async ({ page }) => {
  await page.goto('/continue');
  await expect(page.getByText('This link did not work')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in on this phone' })).toBeVisible();
});

test.describe('route protection', () => {
  test('client pages redirect to sign in', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/request/00000000-0000-4000-8000-000000000001');
    await expect(page).toHaveURL(/\/login\?next=%2Frequest%2F/);
  });

  test('admin pages redirect to admin sign in', async ({ page }) => {
    await page.goto('/admin/clients');
    await expect(page).toHaveURL(/\/admin\/signin\?next=%2Fadmin%2Fclients/);
    await page.goto('/admin/files');
    await expect(page).toHaveURL(/\/admin\/signin\?next=%2Fadmin%2Ffiles/);
    await page.goto('/admin/clients/import');
    await expect(page).toHaveURL(/\/admin\/signin\?next=%2Fadmin%2Fclients%2Fimport/);
    await page.goto('/admin/sharepoint');
    await expect(page).toHaveURL(/\/admin\/signin\?next=%2Fadmin%2Fsharepoint/);
    // Viewing the portal as a client is for signed-in admins only.
    await page.goto('/admin/view-as/00000000-0000-4000-8000-000000000001');
    await expect(page).toHaveURL(/\/admin\/signin\?next=%2Fadmin%2Fview-as%2F/);
  });

  test('client and admin APIs refuse requests without a session', async ({ request }) => {
    expect((await request.post('/api/uploads/start', { data: {} })).status()).toBe(401);
    expect((await request.post('/api/uploads/complete', { data: {} })).status()).toBe(401);
    expect((await request.post('/api/forms/draft', { data: {} })).status()).toBe(401);
    expect((await request.get('/api/admin/folders')).status()).toBe(401);
    expect((await request.get('/api/admin/files/01ABCDEF/download')).status()).toBe(401);
  });

  test('only Vercel Cron can start the repeating-requests job', async ({ request }) => {
    const path = '/api/cron/recurring-requests';
    expect((await request.get(path)).status()).toBe(401);
    expect(
      (await request.get(path, { headers: { authorization: 'Bearer wrong-secret' } })).status(),
    ).toBe(401);
    expect((await request.post(path, { data: {} })).status()).not.toBe(200);
    // With the right secret it runs; here the database is unreachable, so it fails without
    // saying why.
    const res = await request.get(path, {
      headers: { authorization: 'Bearer e2e-only-cron-secret-0123456789abcdef' },
    });
    expect(res.status()).toBe(500);
    expect(await res.json()).toEqual({ error: 'failed' });
    expect(res.headers()['cache-control']).toContain('no-store');
  });

  test('the sync endpoint is off until the sync service is configured', async ({ request }) => {
    expect((await request.post('/api/sync/clients', { data: {} })).status()).toBe(404);
  });

  test('forged session cookies are rejected', async ({ request, baseURL }) => {
    const forged = Buffer.from(
      JSON.stringify({
        v: 1,
        aid: '00000000-0000-4000-8000-000000000001',
        email: 'aleida@quailhollowaccounting.com',
        name: 'X',
        iat: Date.now(),
        lat: Date.now(),
      }),
    ).toString('base64url');
    const res = await request.get('/api/admin/folders', {
      headers: { cookie: `__Host-qh_as=${forged}.AAAA; qh_as=${forged}.AAAA`, origin: baseURL! },
    });
    expect(res.status()).toBe(401);
  });

  test('state-changing endpoints reject other origins', async ({ request }) => {
    const evil = { origin: 'https://evil.example' };
    expect(
      (
        await request.post('/api/auth/otp/request', {
          headers: evil,
          data: { email: 'a@example.com' },
        })
      ).status(),
    ).toBe(403);
    expect((await request.post('/api/auth/otp/verify', { headers: evil, data: {} })).status()).toBe(
      403,
    );
    expect((await request.post('/api/auth/logout', { headers: evil })).status()).toBe(403);
  });

  test('robots may see the sign-in page but not the API or signed-in areas', async ({
    request,
  }) => {
    const robots = await (await request.get('/robots.txt')).text();
    expect(robots).toContain('Allow: /');
    for (const path of ['/api/', '/admin/', '/account/', '/request/']) {
      expect(robots).toContain(`Disallow: ${path}`);
    }
    expect(robots).not.toMatch(/Disallow: \/\s*$/m);
  });

  test('pages are never indexed', async ({ page }) => {
    await page.goto('/login');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
      'content',
      'noindex, nofollow',
    );
  });
});

test.describe('Google and Microsoft sign-in start only from the sign-in pages', () => {
  test('a plain visit to a start address shows the branded sign-in page, not Microsoft', async ({
    request,
  }) => {
    const cases: [string, string][] = [
      ['/api/auth/signin/microsoft', '/admin/signin'],
      ['/api/auth/client/sso/microsoft', '/login'],
      ['/api/auth/client/sso/google', '/login'],
    ];
    for (const [path, page] of cases) {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status()).toBe(303);
      const location = res.headers()['location'] ?? '';
      expect(new URL(location, 'http://portal.test').pathname).toBe(page);
      expect(location).not.toMatch(/microsoftonline|google|live\.com/);
      expect(res.headers()['x-robots-tag']).toBe('noindex, nofollow');
      expect(res.headers()['set-cookie'] ?? '').not.toContain('oauth');
    }
  });

  test('a signed-out HEAD check of a page redirects like a browser visit', async ({ request }) => {
    const res = await request.head('/', { maxRedirects: 0 });
    expect(res.status()).toBe(307);
    expect(new URL(res.headers()['location'] ?? '', 'http://portal.test').pathname).toBe('/login');
  });

  test('a safe return path survives; an unsafe one is dropped', async ({ request }) => {
    const kept = await request.get('/api/auth/signin/microsoft?next=/admin/clients', {
      maxRedirects: 0,
    });
    expect(new URL(kept.headers()['location'] ?? '', 'http://portal.test').search).toBe(
      '?next=%2Fadmin%2Fclients',
    );
    const dropped = await request.get('/api/auth/client/sso/google?next=https://evil.example', {
      maxRedirects: 0,
    });
    expect(new URL(dropped.headers()['location'] ?? '', 'http://portal.test').search).toBe('');
  });

  test('starting sign-in from another site is refused', async ({ request }) => {
    const evil = { origin: 'https://evil.example' };
    for (const path of [
      '/api/auth/signin/microsoft',
      '/api/auth/client/sso/google',
      '/api/auth/client/sso/microsoft',
    ]) {
      expect((await request.post(path, { headers: evil, data: {} })).status()).toBe(403);
    }
  });

  test('the admin button starts with a POST and explains when Microsoft is not set up', async ({
    page,
  }) => {
    await page.goto('/admin/signin');
    const started = page.waitForRequest('**/api/auth/signin/microsoft');
    await page.getByRole('button', { name: 'Sign in with Microsoft' }).click();
    expect((await started).method()).toBe('POST');
    // This test server has no Microsoft app configured, so the portal says so and stays put.
    await expect(page.getByText('That sign-in option is not available right now.')).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/signin/);
  });
});

test.describe('sign-in form', () => {
  test('validates the email and moves to the code step', async ({ page }) => {
    await page.route('**/api/auth/otp/request', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }),
    );
    await page.route('**/api/auth/otp/verify', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: '{"error":"invalid_code"}',
      }),
    );
    await page.goto('/login');
    await page.getByRole('button', { name: 'First time here? Forgot your password?' }).click();
    await page.getByLabel('Email address').fill('not-an-email');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByText('Please enter a valid email address.')).toBeVisible();

    await page.getByLabel('Email address').fill('test.client@example.com');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    const code = page.getByLabel('Enter your code');
    await expect(code).toBeVisible();
    await expect(code).toHaveAttribute('autocomplete', 'one-time-code');
    await expect(code).toHaveAttribute('inputmode', 'numeric');
    await expect(page.getByRole('button', { name: /Send a new code in/ })).toBeDisabled();

    await code.fill('123456');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByText(/That code is not right or has expired/)).toBeVisible();
  });

  test('shows a clear message when rate limited', async ({ page }) => {
    await page.route('**/api/auth/otp/request', (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: '{"error":"rate_limited"}',
      }),
    );
    await page.goto('/login');
    await page.getByRole('button', { name: 'First time here? Forgot your password?' }).click();
    await page.getByLabel('Email address').fill('test.client@example.com');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByText(/Too many attempts/)).toBeVisible();
  });

  test('offers a passkey and email + password, and Google or Microsoft only when set up', async ({
    page,
  }) => {
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toBeVisible();
    await expect(page.getByLabel('Password')).toHaveAttribute('autocomplete', 'current-password');
    // This test server has no Google or Microsoft sign-in configured.
    await expect(page.getByRole('button', { name: /Sign in with (Google|Microsoft)/ })).toHaveCount(
      0,
    );
  });

  test('a password is followed by the authenticator code', async ({ page }) => {
    await page.route('**/api/auth/client/password', async (route) => {
      const body = route.request().postDataJSON() as { password: string };
      await route.fulfill(
        body.password === 'right password here'
          ? {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ ok: true, step: 'totp', factorId: crypto.randomUUID() }),
            }
          : {
              status: 400,
              contentType: 'application/json',
              body: '{"error":"invalid_credentials"}',
            },
      );
    });
    await page.route('**/api/auth/client/mfa/totp', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: '{"error":"invalid_code"}',
      }),
    );
    await page.goto('/login');
    await page.getByLabel('Email address').fill('test.client@example.com');
    await page.getByLabel('Password').fill('wrong password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText(/do not match/)).toBeVisible();

    await page.getByLabel('Password').fill('right password here');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const totp = page.getByLabel('Authenticator code');
    await expect(totp).toHaveAttribute('autocomplete', 'one-time-code');
    await totp.fill('123456');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText(/That code is not right/)).toBeVisible();
  });

  test('explains why a Google or Microsoft sign-in was refused', async ({ page }) => {
    await page.goto('/login?sso=no_match');
    await expect(page.getByText(/not on our list of people who can sign in/)).toBeVisible();
    await page.goto('/login?sso=unverified');
    await expect(page.getByText(/did not share a verified email/)).toBeVisible();
  });

  test('the Sign out buttons work (a form post with Origin: null from our own pages)', async ({
    page,
  }) => {
    for (const [path, action, landing] of [
      ['/login', '/api/auth/logout', /\/login\?signedout=1$/],
      ['/admin/signin', '/api/auth/admin/signout', /\/admin\/signin/],
    ] as const) {
      await page.goto(path);
      // The same plain form the signed-in pages use.
      await page.evaluate((url) => {
        const form = document.createElement('form');
        form.method = 'post';
        form.action = url;
        document.body.appendChild(form);
        form.submit();
      }, action);
      await expect(page).toHaveURL(landing);
    }
  });

  test('signing out really removes the session cookies (Secure, as __Host- cookies need)', async ({
    request,
    baseURL,
  }) => {
    for (const [action, cookie] of [
      ['/api/auth/admin/signout', '__Host-qh_as'],
      ['/api/auth/logout', '__Host-qh_cs'],
    ] as const) {
      const res = await request.post(action, { headers: { origin: baseURL! }, maxRedirects: 0 });
      expect(res.status()).toBe(303);
      const setCookie = res
        .headersArray()
        .filter((h) => h.name.toLowerCase() === 'set-cookie')
        .map((h) => h.value)
        .find((v) => v.startsWith(`${cookie}=`));
      expect(setCookie, `${action} clears ${cookie}`).toBeTruthy();
      expect(setCookie).toMatch(/;\s*Secure/i);
      expect(setCookie).toMatch(/;\s*Path=\//i);
      expect(setCookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    }
  });

  test('setup, sign-in options and people pages need a session', async ({ page }) => {
    for (const path of ['/account/setup', '/people']) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(`/login\\?next=${encodeURIComponent(path)}`));
    }
  });

  test('the office phone number is a tappable link', async ({ page }) => {
    await page.goto('/login');
    const links = page.getByRole('link', { name: '352-723-5062' });
    await expect(links.first()).toBeVisible();
    for (const link of await links.all()) {
      await expect(link).toHaveAttribute('href', 'tel:+13527235062');
    }
  });

  test('the sign-in page says whose portal it is and links to the firm', async ({ page }) => {
    await page.goto('/login');
    await expect(page).toHaveTitle(/Quail Hollow Accounting Client Portal/);
    await expect(
      page.getByRole('img', { name: 'Quail Hollow Accounting Services LLC' }),
    ).toBeVisible();
    await expect(
      page.getByText(
        'Secure client portal for Quail Hollow Accounting clients to share documents and answer questions.',
      ),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'quailhollowaccounting.com' }).first(),
    ).toHaveAttribute('href', 'https://quailhollowaccounting.com');
    await expect(page.getByRole('link', { name: 'Privacy Policy' }).first()).toBeVisible();
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
      'content',
      'Quail Hollow Accounting Client Portal',
    );
  });
});

test.describe('backup admin sign-in by email code', () => {
  test('is offered on the admin sign-in page when enabled', async ({ page }) => {
    await page.route('**/api/auth/admin/code/request', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }),
    );
    await page.goto('/admin/signin');
    await expect(page.getByRole('button', { name: 'Sign in with Microsoft' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Or get a code by email' })).toBeVisible();
    await page.getByLabel('Email address').fill('admin@example.test');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByLabel('Enter your code')).toBeVisible();
  });

  test('its endpoints reject other origins', async ({ request }) => {
    const evil = { origin: 'https://evil.example' };
    expect(
      (
        await request.post('/api/auth/admin/code/request', {
          headers: evil,
          data: { email: 'admin@example.test' },
        })
      ).status(),
    ).toBe(403);
    expect(
      (await request.post('/api/auth/admin/code/verify', { headers: evil, data: {} })).status(),
    ).toBe(403);
  });
});
