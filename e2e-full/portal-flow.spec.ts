import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  devices,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import {
  accessTokenFromCookies,
  adminRest,
  clientRest,
  expectSignedInAt,
  firmDate,
  freshTotp,
  GRAPH_MOCK,
  makePng,
  mockContent,
  mockFiles,
  setSsoIdentity,
  setUpPasswordAndAuthenticator,
  signInWithCode,
  signInWithPassword,
  startClientSetup,
} from './helpers';

/**
 * The whole Phase 1 journey against real Supabase Auth, PostgREST and Postgres (local
 * `supabase start`) and the Graph stand-in, on a phone-sized screen. Fake people only.
 */
test.describe.configure({ mode: 'serial' });

const RUN = Date.now().toString(36);
const ADMIN = process.env.E2E_ADMIN_EMAIL ?? 'admin@example.com';
const TODD = { first: 'Todd', last: 'Test', email: `todd.test.${RUN}@example.com` };
const SAM = { first: 'Sam', last: 'Sample', email: `sam.sample.${RUN}@example.com` };
// Todd's office manager, added by Todd on the People page.
const OLIVIA = { first: 'Olivia', last: 'Office', email: `olivia.office.${RUN}@example.com` };
const TODD_PASSWORD = `blue heron porch light ${RUN}`;
/** Todd's password after the recovery test. */
const TODD_NEW_PASSWORD = `${TODD_PASSWORD} again`;
const WORK_TENANT = '11111111-2222-4333-8444-555555555555';
const DL = "Driver's License";
const BANK = 'Bank Statement';

let admin: Page;
let todd: Page;
let toddContext: BrowserContext;
const ids: { todd?: string; sam?: string; toddDl?: string; toddBank?: string; samDl?: string } = {};
const codes: string[] = [];
let toddSecret = '';
let olivia: Page;
const files = { photo: '', big: '' };

async function phoneContext(browser: Browser) {
  return browser.newContext({ ...devices['Pixel 7'], permissions: ['camera'] });
}

test.beforeAll(async ({ browser }, info) => {
  const dir = info.outputPath('fixtures');
  mkdirSync(dir, { recursive: true });
  files.photo = join(dir, 'license-photo.png');
  writeFileSync(files.photo, makePng());
  // 40 MB "bank statement" PDF, as in the acceptance criteria.
  files.big = join(dir, 'statement-40mb.pdf');
  const pad = Buffer.alloc(40 * 1024 * 1024, 0x20);
  writeFileSync(
    files.big,
    Buffer.concat([Buffer.from('%PDF-1.7\n%âã\n'), pad, Buffer.from('\n%%EOF\n')]),
  );
  admin = await (await phoneContext(browser)).newPage();
  toddContext = await phoneContext(browser);
  todd = await toddContext.newPage();
});

async function addClient(person: typeof TODD): Promise<string> {
  await admin.goto('/admin/clients/new');
  await admin.getByLabel('First name', { exact: true }).fill(person.first);
  await admin.getByLabel('Last name', { exact: true }).fill(person.last);
  await admin.getByLabel('Email', { exact: true }).fill(person.email);
  await admin.getByRole('button', { name: 'Add client' }).click();
  await admin.waitForURL(/\/admin\/clients\/[0-9a-f-]{36}\?created=1/);
  const id = /clients\/([0-9a-f-]{36})/.exec(admin.url())![1]!;
  await admin.getByRole('button', { name: 'Create folder' }).click();
  // The page refreshes into its "linked" state once the folder exists.
  await expect(admin.locator('p', { hasText: 'Linked to' })).toContainText(
    `${person.last}, ${person.first}`,
  );
  return id;
}

async function requestDocs(clientId: string, names: string[]) {
  for (const name of names) await admin.getByLabel(name, { exact: true }).check();
  await admin.getByLabel('Email the client that documents are requested').uncheck();
  await admin
    .getByRole('button', { name: new RegExp(`^Request ${names.length} document`) })
    .click();
  await expect.poll(async () => (await requestIds(clientId)).length).toBe(names.length);
}

async function requestIds(clientId: string) {
  return adminRest<{ id: string; document_types: { slug_for_filename: string } }[]>(
    `document_requests?select=id,document_types(slug_for_filename)&client_id=eq.${clientId}`,
  );
}

test('Aleida signs in with an emailed code and sets up two clients', async () => {
  codes.push(await signInWithCode(admin, '/admin/signin', ADMIN));
  await expectSignedInAt(admin, '/admin');

  ids.todd = await addClient(TODD);
  await requestDocs(ids.todd, [DL, BANK]);
  ids.sam = await addClient(SAM);
  await requestDocs(ids.sam, [DL]);

  const toddReqs = await requestIds(ids.todd);
  ids.toddDl = toddReqs.find((r) => r.document_types.slug_for_filename === 'DriversLicense')!.id;
  ids.toddBank = toddReqs.find((r) => r.document_types.slug_for_filename === 'BankStatement')!.id;
  ids.samDl = (await requestIds(ids.sam))[0]!.id;
  expect(toddReqs).toHaveLength(2);
});

test('the client sets up a password and authenticator on a phone and sees exactly their own requests', async () => {
  // First time: an emailed code proves the address, then a password plus an authenticator app.
  codes.push(await startClientSetup(todd, TODD.email));
  toddSecret = await setUpPasswordAndAuthenticator(todd, TODD_PASSWORD);
  await expectSignedInAt(todd, '/');
  await expect(todd.getByRole('heading', { name: 'Still needed' })).toBeVisible();
  const hrefs = await todd
    .locator('a[href^="/request/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(new Set(hrefs)).toEqual(new Set([`/request/${ids.toddDl}`, `/request/${ids.toddBank}`]));
});

test('a photo of a fake license lands in the ID folder with the firm name', async () => {
  await todd.goto(`/request/${ids.toddDl}`);
  await todd.locator('input[type=file][capture]').setInputFiles(files.photo);
  await todd.getByRole('button', { name: 'Send to Quail Hollow' }).click();
  await expect(todd.getByText(`Thank you! We received your ${DL}.`)).toBeVisible({
    timeout: 60_000,
  });

  const all = await mockFiles();
  const photo = all.find(
    (f) => f.path === `Clients/Test, Todd/Individual/ID/TTest_DriversLicense_${firmDate()}.jpg`,
  );
  expect(photo, JSON.stringify(all.map((f) => f.path))).toBeTruthy();
  const bytes = await mockContent(photo!.id);
  expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]); // re-encoded as JPEG in the browser
});

test('a three-page scan arrives as one PDF', async () => {
  await todd.goto(`/request/${ids.toddBank}`);
  await todd.getByRole('button', { name: /Scan document/ }).click();
  const scanner = todd.getByRole('dialog', { name: 'Scan document' });
  for (let page = 1; page <= 3; page++) {
    await scanner.getByRole('button', { name: `Capture page ${page}` }).click({ timeout: 20_000 });
    await expect(
      scanner.getByText(`${page} page${page === 1 ? '' : 's'}`, { exact: true }),
    ).toBeVisible();
  }
  await scanner.getByRole('button', { name: 'Done' }).click();
  await expect(todd.getByText('3-page scan')).toBeVisible();
  await todd.getByRole('button', { name: 'Send to Quail Hollow' }).click();
  await expect(todd.getByText(`Thank you! We received your ${BANK}.`)).toBeVisible({
    timeout: 60_000,
  });

  const scan = (await mockFiles()).find(
    (f) =>
      f.path ===
      `Clients/Test, Todd/Individual/Income Documents/2025/TTest_BankStatement_2025_${firmDate()}.pdf`,
  );
  expect(scan).toBeTruthy();
  const pdf = await PDFDocument.load(await mockContent(scan!.id));
  expect(pdf.getPageCount()).toBe(3);
});

test('a 40 MB PDF uploads in chunks and keeps the earlier file', async () => {
  await todd.getByRole('button', { name: 'Send another file for this item' }).click();
  await todd.locator('input[type=file]:not([capture])').setInputFiles(files.big);
  await todd.getByRole('button', { name: 'Send to Quail Hollow' }).click();
  await expect(todd.getByText(`Thank you! We received your ${BANK}.`)).toBeVisible({
    timeout: 180_000,
  });

  const big = (await mockFiles()).find(
    (f) =>
      f.path ===
      `Clients/Test, Todd/Individual/Income Documents/2025/TTest_BankStatement_2025_${firmDate()} 1.pdf`,
  );
  expect(big?.size).toBe(40 * 1024 * 1024 + 22);
});

test('Take photo uses the in-browser camera with review before sending', async () => {
  // A freshly opened request page shows the upload choices straight away.
  await todd.goto(`/request/${ids.toddBank}`);
  const before = new Set((await mockFiles()).map((f) => f.path));
  await todd.getByRole('button', { name: /Take photo/ }).click();
  const camera = todd.getByRole('dialog', { name: 'Take photo' });
  await camera.getByRole('button', { name: 'Take picture' }).click({ timeout: 20_000 });
  // Review screen: the picture can be retaken before it is used.
  await camera.getByRole('button', { name: 'Retake' }).click();
  await camera.getByRole('button', { name: 'Take picture' }).click({ timeout: 20_000 });
  await camera.getByRole('button', { name: 'Use photo' }).click();
  await expect(camera).toBeHidden();
  await expect(todd.getByText(/^Photo/)).toBeVisible();
  await todd.getByRole('button', { name: 'Send to Quail Hollow' }).click();
  await expect(todd.getByText(`Thank you! We received your ${BANK}.`)).toBeVisible({
    timeout: 60_000,
  });

  // Exactly one new file, named the firm's way, in the same folder as the earlier scans.
  const added = (await mockFiles()).filter((f) => !before.has(f.path));
  expect(added.map((f) => f.path)).toHaveLength(1);
  expect(added[0]!.path).toMatch(
    new RegExp(
      `^Clients/Test, Todd/Individual/Income Documents/2025/TTest_BankStatement_2025_${firmDate()}( \\d+)?\\.(jpg|pdf)$`,
    ),
  );
});

test('the client can view a file they sent, straight from SharePoint', async () => {
  await todd.goto(`/request/${ids.toddBank}`);
  const view = todd.getByRole('link', { name: /^View TTest_BankStatement_2025_/ }).first();
  await expect(view).toBeVisible();
  const href = await view.getAttribute('href');
  expect(href).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}\/view$/);
  // The portal only checks ownership and hands the browser SharePoint's own link.
  const res = await todd.request.get(href!, { maxRedirects: 0 });
  expect(res.status()).toBe(302);
  expect(res.headers().location?.startsWith(`${GRAPH_MOCK}/content/`)).toBe(true);
  expect(res.headers()['cache-control']).toContain('no-store');

  // An upload that is not this client's (or does not exist) is never revealed.
  const other = await todd.request.get('/api/uploads/00000000-0000-4000-8000-000000000000/view', {
    maxRedirects: 0,
  });
  expect(other.status()).toBe(303);
  expect(other.headers().location).toContain('/?file=missing');
});

test("a client cannot see or upload to another client's request", async () => {
  // The page: not found, not "forbidden", so it does not even confirm the request exists.
  await todd.goto(`/request/${ids.samDl}`);
  await expect(todd.getByRole('heading', { name: 'We could not find that page' })).toBeVisible();

  // The upload API, with Todd's session.
  const start = await todd.request.post('/api/uploads/start', {
    headers: { origin: new URL(todd.url()).origin },
    data: {
      requestId: ids.samDl,
      mime: 'application/pdf',
      size: 1000,
      pageCount: 1,
      captureMethod: 'file',
      originalName: 'x.pdf',
    },
  });
  expect([403, 404]).toContain(start.status());

  // Straight to the database API with Todd's own token: row level security.
  const token = accessTokenFromCookies(await toddContext.cookies());
  const reqs = await clientRest(token, 'document_requests?select=id');
  expect(reqs.status).toBe(200);
  expect(new Set((reqs.body as { id: string }[]).map((r) => r.id))).toEqual(
    new Set([ids.toddDl, ids.toddBank]),
  );
  const clients = await clientRest(token, 'clients?select=id');
  expect((clients.body as { id: string }[]).map((c) => c.id)).toEqual([ids.todd]);
  expect((await clientRest(token, `document_requests?select=id&id=eq.${ids.samDl}`)).body).toEqual(
    [],
  );
  expect((await clientRest(token, `uploads?select=id&client_id=eq.${ids.sam}`)).body).toEqual([]);
  // Admin-only columns stay hidden even for the client's own record.
  expect((await clientRest(token, 'clients?select=sharepoint_folder_id')).status).not.toBe(200);
  expect((await clientRest(token, 'audit_log?select=id')).status).not.toBe(200);
});

test('Aleida accepts the license, browses the files and sees the audit trail', async () => {
  await admin.goto(`/admin/clients/${ids.todd}`);
  await expect(admin.getByText(`TTest_DriversLicense_${firmDate()}.jpg`)).toBeVisible();
  const dlItem = admin.locator('li', { hasText: DL }).first();
  await dlItem.getByRole('button', { name: 'Accept' }).click();
  await expect(dlItem.getByText('Accepted', { exact: true })).toBeVisible();

  // The client's list moves it to Received.
  await todd.goto('/');
  await expect(todd.locator('section', { hasText: 'Received' }).getByText(DL)).toBeVisible();

  // File browser: the client's folder, a portal badge, and an audited download link.
  await admin.goto(`/admin/clients/${ids.todd}`);
  await admin.getByRole('link', { name: 'Browse files' }).click();
  await expect(admin.getByRole('navigation', { name: 'Folder path' })).toContainText('Test, Todd');
  await admin.getByRole('link', { name: 'Individual', exact: true }).click();
  await admin.getByRole('link', { name: 'ID', exact: true }).click();
  const row = admin.locator('li', { hasText: `TTest_DriversLicense_${firmDate()}.jpg` });
  await expect(row.getByText('From portal')).toBeVisible();
  const href = await row.getByRole('link', { name: 'Download' }).getAttribute('href');
  const download = await admin.request.get(href!, { maxRedirects: 0 });
  expect(download.status()).toBe(302);
  expect(download.headers().location?.startsWith(`${GRAPH_MOCK}/content/`)).toBe(true);

  // Audit trail covers sign-ins, uploads and admin actions.
  type Row = { action: string; metadata: unknown; target_id: string | null };
  const audit = await adminRest<Row[]>(
    'audit_log?select=action,metadata,target_id&order=id.desc&limit=500',
  );
  const actions = new Set(audit.map((r) => r.action));
  for (const a of [
    'admin.login',
    'client.created',
    'client.folder_created',
    'request.created',
    'client.otp_requested',
    'client.login',
    'upload.started',
    'upload.completed',
    'request.accepted',
    'file.downloaded',
  ]) {
    expect(actions, a).toContain(a);
  }
  await admin.goto('/admin/audit');
  await expect(admin.getByText('upload.completed').first()).toBeVisible();
});

test('Connect SharePoint shows what the portal app can reach and saves the folder', async () => {
  await admin.goto('/admin/sharepoint');
  // Scope to the page content: the admin menu also has a "Clients" link.
  const main = admin.getByRole('main');
  await expect(main.getByText('Working')).toBeVisible();
  await main.getByRole('link', { name: /Quail Hollow Clients/ }).click();
  await expect(main.getByRole('heading', { name: '2. Choose the document library' })).toBeVisible();
  await main.getByRole('link', { name: /Documents/ }).click();
  await expect(
    main.getByRole('heading', { name: '3. Choose the client folders folder' }),
  ).toBeVisible();
  await main.getByRole('link', { name: /^Clients/ }).click();
  await admin.waitForURL(/folder=E2EROOT/);
  await expect(main.getByRole('link', { name: /^Test, Todd/ })).toBeVisible();
  admin.once('dialog', (d) => void d.accept());
  await admin.getByRole('button', { name: 'Use this folder for client folders' }).click();
  await admin.waitForURL(/\/admin\/files\?connected=1/);
  await expect(admin.getByText('SharePoint connected')).toBeVisible();
  await expect(admin.getByRole('link', { name: 'Test, Todd', exact: true })).toBeVisible();

  const saved = await adminRest<{ key: string; value: string }[]>(
    'portal_settings?select=key,value',
  );
  expect(saved.find((r) => r.key === 'sp_root_folder_id')?.value).toBe('E2EROOT');
  const audit = await adminRest<{ action: string }[]>(
    'audit_log?select=action&action=eq.settings.sharepoint_connected',
  );
  expect(audit.length).toBeGreaterThan(0);
});

test('the main contact adds an office manager, who signs in with Google and sees the same requests', async ({
  browser,
}) => {
  await todd.goto('/people');
  await todd.getByLabel('First name').fill(OLIVIA.first);
  await todd.getByLabel('Last name').fill(OLIVIA.last);
  await todd.getByLabel('Their email').fill(OLIVIA.email);
  await todd.getByLabel('Email them an invite now').uncheck();
  await todd.getByRole('button', { name: 'Add person' }).click();
  await expect(todd.getByText(`${OLIVIA.first} can now sign in`)).toBeVisible();
  await expect(todd.locator('li', { hasText: OLIVIA.email })).toBeVisible();

  await setSsoIdentity('google', {
    email: OLIVIA.email.toUpperCase(),
    email_verified: true,
    name: 'Olivia Office',
  });
  olivia = await (await phoneContext(browser)).newPage();
  await olivia.goto('/login');
  await olivia.getByRole('button', { name: 'Sign in with Google' }).click();
  await expectSignedInAt(olivia, '/');
  const hrefs = await olivia
    .locator('a[href^="/request/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(new Set(hrefs)).toEqual(new Set([`/request/${ids.toddDl}`, `/request/${ids.toddBank}`]));
  // Only the main contact manages people.
  await expect(olivia.getByRole('link', { name: 'People' })).toHaveCount(0);
  await olivia.goto('/people');
  await olivia.waitForURL((u) => u.pathname === '/');

  const logins = await adminRest<{ metadata: { method?: string } }[]>(
    `audit_log?select=metadata&action=eq.client.login&target_id=eq.${ids.todd}`,
  );
  expect(new Set(logins.map((r) => r.metadata.method))).toEqual(new Set(['password', 'google']));
});

test('Google or Microsoft sign-in is refused for an email that is not approved or not verified', async ({
  browser,
}) => {
  const page = await (await phoneContext(browser)).newPage();
  await setSsoIdentity('microsoft', {
    email: `stranger.${RUN}@example.com`,
    tid: WORK_TENANT,
    xms_edov: true,
  });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with Microsoft' }).click();
  await page.waitForURL(/\/login\?sso=no_match/);
  await expect(page.getByText('is not on our list of people who can sign in')).toBeVisible();

  // A work account whose email domain Microsoft has not verified, even for an approved email.
  await setSsoIdentity('microsoft', { email: SAM.email, tid: WORK_TENANT, xms_edov: false });
  await page.getByRole('button', { name: 'Sign in with Microsoft' }).click();
  await page.waitForURL(/\/login\?sso=unverified/);
  // Start from a clean /login so the next wait sees the Google round trip finish (the
  // button navigates only after its POST returns, and the URL already says unverified).
  await page.goto('/login');
  await setSsoIdentity('google', { email: SAM.email, email_verified: false });
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await page.waitForURL(/\/login\?sso=unverified/);
  await page.goto('/');
  await page.waitForURL((u) => u.pathname === '/login');
});

test('Sam sets up a passkey with an emailed code, then signs in with the passkey alone', async ({
  browser,
}) => {
  const context = await phoneContext(browser);
  const page = await context.newPage();
  // A built-in passkey authenticator that approves every prompt (Face ID / fingerprint).
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  codes.push(await startClientSetup(page, SAM.email));
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await expectSignedInAt(page, '/');
  await expect(page.locator(`a[href="/request/${ids.samDl}"]`)).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL((u) => u.pathname === '/login');
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expectSignedInAt(page, '/');
  await expect(page.locator(`a[href="/request/${ids.samDl}"]`)).toBeVisible();
});

test('a password alone or an emailed code alone never reaches documents; recovery needs the authenticator', async ({
  browser,
}) => {
  // Password + authenticator: full sign-in.
  const page = await (await phoneContext(browser)).newPage();
  await signInWithPassword(page, TODD.email, TODD_PASSWORD, toddSecret);
  await expectSignedInAt(page, '/');

  // A wrong password is refused without saying whether the email exists.
  const wrong = await (await phoneContext(browser)).newPage();
  await wrong.goto('/login');
  await wrong.getByLabel('Email address').fill(TODD.email);
  await wrong.getByLabel('Password').fill('not the right password');
  await wrong.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(wrong.getByText('do not match')).toBeVisible();

  // An emailed code alone: only the setup screen, which asks for the authenticator first.
  const context = await phoneContext(browser);
  const setup = await context.newPage();
  codes.push(await startClientSetup(setup, TODD.email));
  await expect(setup.getByRole('heading', { name: 'Confirm it is you' })).toBeVisible();
  await setup.goto('/');
  await setup.waitForURL((u) => u.pathname === '/account/setup');
  const start = await setup.request.post('/api/uploads/start', {
    headers: { origin: new URL(setup.url()).origin },
    data: {
      requestId: ids.toddBank,
      mime: 'application/pdf',
      size: 1000,
      pageCount: 1,
      captureMethod: 'file',
      originalName: 'x.pdf',
    },
  });
  expect(start.status()).toBe(403);
  // Its database token reads nothing, even straight from the database API.
  const token = accessTokenFromCookies(await context.cookies());
  expect((await clientRest(token, 'clients?select=id')).body).toEqual([]);
  expect((await clientRest(token, 'document_requests?select=id')).body).toEqual([]);
  expect((await clientRest(token, 'client_users?select=id')).body).toEqual([]);

  // Recovery: the authenticator code, then a new password.
  await setup.getByLabel('Authenticator code').fill(await freshTotp(toddSecret));
  await setup.getByRole('button', { name: 'Continue', exact: true }).click();
  await setup.getByLabel('New password').fill(TODD_NEW_PASSWORD);
  await setup.getByLabel('Type it again').fill(TODD_NEW_PASSWORD);
  await setup.getByRole('button', { name: 'Save password' }).click();
  await expectSignedInAt(setup, '/');
});

// Runs after recovery: the phone's sign-in counts as an email action for Todd in Supabase
// Auth (one per 60 seconds), so an emailed code for him right after it would be refused.
test('Continue on your phone: a QR code signs the phone in to that one item, and the computer sees the file arrive', async ({
  browser,
}) => {
  // Todd on a computer (the code is offered on large screens only).
  const desk = await (
    await browser.newContext({ viewport: { width: 1280, height: 900 } })
  ).newPage();
  await signInWithPassword(desk, TODD.email, TODD_NEW_PASSWORD, toddSecret);
  await desk.waitForURL((u) => !u.pathname.startsWith('/login'));
  await desk.goto(`/request/${ids.toddBank}`);
  const card = desk.getByTestId('phone-handoff');
  await card.getByRole('button', { name: 'Show a code for my phone' }).click();
  await expect(
    card.getByRole('img', { name: 'QR code to open this item on your phone' }),
  ).toBeVisible();
  const url = await card.locator('[data-handoff-url]').getAttribute('data-handoff-url');
  expect(url).toMatch(/\/continue#\S+$/);
  // The code travels in the fragment, so no server ever logs it.
  expect(new URL(url!).search).toBe('');

  // The phone opens the link: signed in, on that item, with nothing else in reach.
  const phone = await (await phoneContext(browser)).newPage();
  await phone.goto(url!);
  await phone.waitForURL(new RegExp(`/request/${ids.toddBank}$`));
  await expect(
    phone.getByText('You are signed in on this phone to send this item only.'),
  ).toBeVisible();
  await expect(phone.getByRole('link', { name: '← Back to my list' })).toHaveCount(0);
  for (const path of ['/', '/people', `/request/${ids.toddDl}`]) {
    await phone.goto(path);
    await expect(phone).toHaveURL(new RegExp(`/request/${ids.toddBank}$`));
  }
  const elsewhere = await phone.evaluate(
    async ([other, own]) => {
      const start = await fetch('/api/uploads/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: other,
          mime: 'application/pdf',
          size: 1000,
          captureMethod: 'file',
        }),
      });
      const people = await fetch('/api/auth/client/handoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: own }),
      });
      return [start.status, people.status];
    },
    [ids.toddDl!, ids.toddBank!],
  );
  // Another item's upload is refused, and the phone cannot make codes of its own.
  expect(elsewhere).toEqual([403, 403]);

  // Send a file from the phone.
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 400]);
  await phone.locator('input[type=file]:not([capture])').setInputFiles({
    name: 'statement.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  });
  await phone.getByRole('button', { name: 'Send to Quail Hollow' }).click();
  await expect(phone.getByText(`Thank you! We received your ${BANK}.`)).toBeVisible({
    timeout: 60_000,
  });
  await expect(phone.getByText(/your computer shows it too/)).toBeVisible();
  await expect(phone.getByRole('link', { name: 'Back to my list' })).toHaveCount(0);

  // The computer notices on its own.
  await expect(desk.getByText('Received from your phone. Thank you!')).toBeVisible({
    timeout: 30_000,
  });

  // The code works once, and the landing page drops it from the address bar.
  const again = await (await phoneContext(browser)).newPage();
  await again.goto(url!);
  await expect(again.getByText('This code was already used')).toBeVisible();
  await expect(again).toHaveURL(/\/continue$/);

  type Row = { action: string; metadata: Record<string, unknown> | null };
  const audit = await adminRest<Row[]>(
    'audit_log?select=action,metadata&action=in.(client.phone_handoff_created,client.login,client.login_failed)&order=id.desc&limit=30',
  );
  expect(audit.some((a) => a.action === 'client.phone_handoff_created')).toBe(true);
  expect(
    audit.some((a) => a.action === 'client.login' && a.metadata?.method === 'phone_handoff'),
  ).toBe(true);
  expect(
    audit.some((a) => a.action === 'client.login_failed' && a.metadata?.reason === 'used'),
  ).toBe(true);
});

test('Aleida removes the office manager, who is signed out and cannot sign in again', async () => {
  await admin.goto(`/admin/clients/${ids.todd}`);
  const row = admin.locator('li', { hasText: OLIVIA.email });
  await expect(row.getByText('Active')).toBeVisible();
  admin.once('dialog', (d) => void d.accept());
  await row.getByRole('button', { name: 'Remove' }).click();
  await expect(admin.getByText('Removed. They can no longer sign in.')).toBeVisible();
  await expect(admin.locator('li', { hasText: OLIVIA.email })).toHaveCount(0);

  await olivia.goto('/');
  await olivia.waitForURL((u) => u.pathname === '/login');
  await setSsoIdentity('google', { email: OLIVIA.email, email_verified: true });
  await olivia.getByRole('button', { name: 'Sign in with Google' }).click();
  await olivia.waitForURL(/\/login\?sso=no_match/);
});

test('a client whose first invoice went out is added, filed and invited automatically', async () => {
  // What quail-hollow-sync sends when a Notion client becomes Active (signed like the real one).
  const secret = process.env.E2E_SYNC_SECRET ?? '';
  const call = async (body: unknown, key = secret) => {
    const raw = JSON.stringify(body);
    const ts = String(Math.floor(Date.now() / 1000));
    const mac = createHmac('sha256', key)
      .update(`v1:${ts}:POST:/api/sync/invite:${raw}`)
      .digest('hex');
    return admin.request.post('/api/sync/invite', {
      headers: {
        'content-type': 'application/json',
        'x-qh-timestamp': ts,
        'x-qh-signature': `v1=${mac}`,
      },
      data: raw,
    });
  };
  const notion = randomBytes(16).toString('hex');
  const NORA = { first: 'Nora', last: 'Notion', email: `nora.notion.${RUN}@example.com` };
  const body = {
    client: {
      notion_page_id: notion,
      email: NORA.email,
      first_name: NORA.first,
      last_name: NORA.last,
      client_type: 'Business + Owner Personal',
      company: 'Notion Test Farms LLC',
    },
  };

  // Only the sync service can call it.
  expect((await call(body, 'not-the-secret-'.repeat(3))).status()).toBe(401);

  const first = await call(body);
  expect(first.status()).toBe(200);
  const r = (await first.json()) as Record<string, unknown>;
  // No email service in this run, so the invite itself reports failed.
  expect(r).toMatchObject({
    ok: true,
    result: 'invited',
    folder: 'created',
    skipped_business: 0,
    invite: 'failed',
  });
  expect(r.requested).toEqual(expect.any(Number));
  const id = r.portal_id as string;

  const [client] = await adminRest<
    {
      status: string;
      entity_types: string[];
      notion_page_id: string;
      sharepoint_folder_path: string;
    }[]
  >(`clients?select=status,entity_types,notion_page_id,sharepoint_folder_path&id=eq.${id}`);
  expect(client).toMatchObject({
    status: 'invited',
    entity_types: ['individual', 'other'],
    notion_page_id: notion.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'),
    sharepoint_folder_path: 'Notion, Nora',
  });
  expect(await adminRest(`client_users?select=role,email&client_id=eq.${id}`)).toEqual([
    { role: 'primary', email: NORA.email },
  ]);

  // Both starter bundles: last tax year where a year is needed, the business name where
  // documents are filed per business.
  type Req = {
    tax_year: number | null;
    business_name: string | null;
    document_types: { name: string; requires_year: boolean; target_subfolder: string };
  };
  const reqs = await adminRest<Req[]>(
    `document_requests?select=tax_year,business_name,document_types(name,requires_year,target_subfolder)&client_id=eq.${id}`,
  );
  expect(reqs).toHaveLength(r.requested as number);
  const names = reqs.map((q) => q.document_types.name);
  expect(names).toEqual(expect.arrayContaining([DL, 'W-2', 'EIN Letter']));
  const lastYear = Number(firmDate().slice(0, 4)) - 1;
  for (const q of reqs) {
    expect(q.tax_year).toBe(q.document_types.requires_year ? lastYear : null);
    expect(q.business_name).toBe(
      q.document_types.target_subfolder.includes('{business}') ? 'Notion Test Farms LLC' : null,
    );
  }

  // Calling again adds nothing: same client, folder already linked, no new requests.
  expect(await (await call(body)).json()).toMatchObject({
    result: 'invited',
    portal_id: id,
    folder: 'linked',
    requested: 0,
  });
  expect(await adminRest(`document_requests?select=id&client_id=eq.${id}`)).toHaveLength(
    reqs.length,
  );

  // Aleida sees the client, the folder and the requests.
  await admin.goto(`/admin/clients/${id}`);
  await expect(admin.locator('p', { hasText: 'Linked to' })).toContainText('Notion, Nora');
  await expect(admin.getByText(`${DL} (front and back)`).first()).toBeVisible();

  // A record the portal cannot use is left for Aleida, and nothing is created.
  const noEmail = randomBytes(16).toString('hex');
  expect(
    await (
      await call({ client: { notion_page_id: noEmail, first_name: 'No', last_name: 'Email' } })
    ).json(),
  ).toEqual({ ok: true, result: 'needs_review', reason: 'email' });
  // A client Aleida already added by hand (same email) is linked, not added twice, and is
  // not invited again because they already sign in.
  expect(
    await (
      await call({
        client: {
          notion_page_id: noEmail,
          email: SAM.email,
          first_name: SAM.first,
          last_name: SAM.last,
        },
      })
    ).json(),
  ).toEqual({ ok: true, result: 'already_invited', portal_id: ids.sam });
  const [sam] = await adminRest<{ notion_page_id: string }[]>(
    `clients?select=notion_page_id&id=eq.${ids.sam}`,
  );
  expect(sam?.notion_page_id?.replace(/-/g, '')).toBe(noEmail);

  const audit = await adminRest<{ action: string; metadata: Record<string, unknown> }[]>(
    `audit_log?select=action,metadata&target_id=eq.${id}&order=id.asc`,
  );
  expect(audit.map((a) => a.action)).toEqual(
    expect.arrayContaining(['client.created', 'client.folder_created', 'sync.auto_invited']),
  );
});

test('no file bytes, sign-in codes or upload links are stored', async () => {
  const tables = ['audit_log', 'uploads', 'document_requests', 'clients', 'client_users'];
  const dump = JSON.stringify(
    await Promise.all(tables.map((t) => adminRest<unknown[]>(`${t}?select=*&limit=1000`))),
  );
  expect(dump).not.toContain(`${GRAPH_MOCK}/upload/`);
  // A stored code would be a string value ("123456"); bare digits also occur in timestamps.
  for (const code of codes) expect(dump).not.toContain(`"${code}"`);
  // Nor the authenticator key or a password.
  expect(dump).not.toContain(toddSecret);
  expect(dump).not.toContain(TODD_PASSWORD);
  const uploads = await adminRest<
    { size_bytes: number; sharepoint_item_id: string; status: string }[]
  >(`uploads?select=size_bytes,sharepoint_item_id,status&client_id=eq.${ids.todd}`);
  // License photo, 3-page scan, 40 MB PDF, the in-browser camera photo and the file sent
  // from the phone.
  expect(uploads.filter((u) => u.status === 'complete')).toHaveLength(5);
  expect(
    uploads.every((u) => u.status !== 'complete' || (u.sharepoint_item_id && u.size_bytes > 0)),
  ).toBe(true);
});
