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
const BANK = 'Personal Bank Statement';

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
  await expect(admin.getByText('Removed. They no longer see this account.')).toBeVisible();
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

// Forms: Aleida builds one in admin and sends it with rows pasted from Excel; the client fills
// it in on a computer. SSNs are typed in the browser only and never stored by the portal.
const FRAN = { first: 'Fran', last: 'Form', email: `fran.form.${RUN}@example.com` };
const FRAN_PASSWORD = `green kettle garden gate ${RUN}`;
const CHECKS_FORM = `Petty Cash Checks ${RUN}`;
// An obviously fake number that passes the format rules.
const FAKE_SSN = '123-45-6789';
const forms: { client?: string; checks?: string; dependents?: string } = {};
let fran: Page;

async function draftOf(requestId: string): Promise<string | null> {
  const rows = await adminRest<{ data: unknown }[]>(
    `form_drafts?select=data&request_id=eq.${requestId}`,
  );
  return rows[0] ? JSON.stringify(rows[0].data) : null;
}

test('Aleida builds a form, previews it and sends it with rows pasted from Excel', async () => {
  await admin.goto('/admin/document-types/new');
  await admin.getByRole('radio', { name: /^Form/ }).check();
  await admin.getByLabel('Name (shown to clients)').fill(CHECKS_FORM);
  await admin.getByLabel('Filename slug').fill('PettyCash');
  await admin.getByLabel('Target subfolder').fill('Bookkeeping');
  await admin.getByRole('button', { name: 'Start from Check register' }).click();
  await expect(admin.getByText('The form is ready to save.')).toBeVisible();

  // Preview as client: sample rows from the office, nothing saved or sent.
  await admin.getByRole('tab', { name: 'Preview as client' }).click();
  await expect(admin.getByText('Preview: this is what the client sees.')).toBeVisible();
  await expect(admin.getByText('0 of 3 done')).toBeVisible();
  await admin.getByRole('tab', { name: 'Questions' }).click();

  await admin.getByRole('button', { name: 'Save document type' }).click();
  await admin.waitForURL(/\/admin\/document-types\?saved=1/);
  const listed = admin.locator('li', { hasText: CHECKS_FORM }).first();
  await expect(listed.getByText('Form', { exact: true })).toBeVisible();
  await expect(admin.locator('li', { hasText: 'Dependent Card' }).first()).toBeVisible();

  // A new client, then both forms: the check rows are pasted from Excel with a header row.
  forms.client = await addClient(FRAN);
  await admin.getByLabel(CHECKS_FORM).check();
  await admin.getByLabel('Dependent Card').check();
  await admin
    .getByLabel(/^Paste from Excel/)
    .fill('Check #\tDate\tAmount\n1001\t1/5/2026\t$45.10\n1002\t1/9/2026\t120\n');
  await expect(admin.getByText('2 rows ready (matched by the header row).')).toBeVisible();
  await admin.getByLabel('Email the client that documents are requested').uncheck();
  await admin.getByRole('button', { name: /^Request 2 documents/ }).click();
  await expect.poll(async () => (await requestIds(forms.client!)).length).toBe(2);

  const reqs = await requestIds(forms.client);
  forms.checks = reqs.find((r) => r.document_types.slug_for_filename === 'PettyCash')!.id;
  forms.dependents = reqs.find((r) => r.document_types.slug_for_filename === 'Dependents')!.id;
  const [checks] = await adminRest<{ form_prefill: unknown }[]>(
    `document_requests?select=form_prefill&id=eq.${forms.checks}`,
  );
  expect(checks!.form_prefill).toEqual({
    checks: [
      { check_number: '1001', date: '2026-01-05', amount: '45.10' },
      { check_number: '1002', date: '2026-01-09', amount: '120.00' },
    ],
  });
});

test('the client fills in the check register, with drafts saved as they go', async ({
  browser,
}) => {
  fran = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  // Leaving with typed answers asks first; these tests always continue.
  fran.on('dialog', (d) => void d.accept());
  codes.push(await startClientSetup(fran, FRAN.email));
  await setUpPasswordAndAuthenticator(fran, FRAN_PASSWORD);
  await expectSignedInAt(fran, '/');
  await expect(fran.locator(`a[href="/request/${forms.checks}"]`)).toContainText(
    'Fill in this form',
  );

  await fran.goto(`/request/${forms.checks}`);
  await expect(fran.getByText('Check # 1001 · Date 01/05/2026 · Amount $45.10')).toBeVisible();
  await expect(fran.getByText('0 of 2 done')).toBeVisible();
  // Only the office's rows: the client cannot add checks of their own.
  await expect(fran.getByRole('button', { name: '+ Add a row' })).toHaveCount(0);
  await fran.locator('#f-checks-0-paid_to').fill('Sample Office Supply Co.');
  await fran.locator('#f-checks-0-purpose').fill('Printer paper');
  await expect(fran.getByText('1 of 2 done')).toBeVisible();
  await expect.poll(() => draftOf(forms.checks!), { timeout: 30_000 }).toContain('Printer paper');

  // Coming back later: the draft is still there and the office values cannot change.
  await fran.reload();
  await expect(fran.locator('#f-checks-0-purpose')).toHaveValue('Printer paper');
  await expect(fran.locator('#f-checks-0-check_number')).toHaveCount(0);
  await fran.locator('#f-checks-1-paid_to').fill('Sample Hardware');
  await fran.locator('#f-checks-1-purpose').fill('Shelf brackets');
  await fran.getByRole('button', { name: 'Review and submit' }).click();
  await expect(fran.getByRole('heading', { name: 'Check your answers' })).toBeVisible();
  await fran.getByRole('button', { name: 'Submit to Quail Hollow' }).click();
  await expect(fran.getByText('We received your form. It is locked now')).toBeVisible({
    timeout: 60_000,
  });
  await expect(fran.getByRole('button', { name: 'Review and submit' })).toHaveCount(0);

  const pdf = (await mockFiles()).find(
    (f) => f.path === `Clients/Form, Fran/Bookkeeping/FForm_PettyCash_${firmDate()}.pdf`,
  );
  expect(pdf).toBeTruthy();
  expect((await PDFDocument.load(await mockContent(pdf!.id))).getPageCount()).toBeGreaterThan(0);

  // Once submitted, a form cannot be sent again until Aleida reopens it.
  const again = await fran.request.post('/api/uploads/start', {
    headers: { origin: new URL(fran.url()).origin },
    data: {
      requestId: forms.checks,
      mime: 'application/pdf',
      size: 1000,
      pageCount: 1,
      captureMethod: 'form',
    },
  });
  expect(again.status()).toBe(409);
});

test('the Dependent Card never saves an SSN, is locked once submitted and reopens for a redo', async () => {
  const origin = new URL(fran.url()).origin;
  // A form only takes a PDF built from its answers, not a photo or a file.
  const wrongWay = await fran.request.post('/api/uploads/start', {
    headers: { origin },
    data: {
      requestId: forms.dependents,
      mime: 'application/pdf',
      size: 1000,
      pageCount: 1,
      captureMethod: 'file',
    },
  });
  expect(wrongWay.status()).toBe(400);

  // Even a draft sent straight to the server with an SSN in it is stored without it.
  const direct = await fran.request.post('/api/forms/draft', {
    headers: { origin },
    data: {
      requestId: forms.dependents,
      data: { dependents: [{ first_name: 'Robin', ssn: FAKE_SSN }] },
    },
  });
  expect(direct.status()).toBe(200);
  expect(await draftOf(forms.dependents!)).toBe('{"dependents":[{"first_name":"Robin"}]}');

  await fran.goto(`/request/${forms.dependents}`);
  await expect(fran.locator('#f-dependents-0-first_name')).toHaveValue('Robin');
  await fran.locator('#f-dependents-0-last_name').fill('Form');
  await fran.locator('#f-dependents-0-date_of_birth').fill('2015-04-01');
  await fran.locator('#f-dependents-0-ssn').fill(FAKE_SSN);
  await expect(fran.locator('#f-dependents-0-ssn')).toHaveAttribute('type', 'password');
  await fran.locator('#f-dependents-0-ssn-confirm').fill(FAKE_SSN);
  await fran.locator('#f-dependents-0-relationship').selectOption('Daughter');
  await expect.poll(() => draftOf(forms.dependents!), { timeout: 30_000 }).toContain('Daughter');
  const draft = (await draftOf(forms.dependents!))!;
  expect(draft).not.toContain('6789');
  expect(draft).not.toContain('ssn');

  await fran.getByLabel(/The information above is true/).check();
  await fran.getByRole('button', { name: 'Review and submit' }).click();
  await expect(fran.getByText('***-**-6789')).toBeVisible();
  await expect(fran.getByText(FAKE_SSN)).toHaveCount(0);
  await fran.getByRole('button', { name: 'Submit to Quail Hollow' }).click();
  await expect(fran.getByText('We received your form. It is locked now')).toBeVisible({
    timeout: 60_000,
  });
  const pattern = new RegExp(
    `^Clients/Form, Fran/Dependents/FForm_Dependents_\\d{4}_${firmDate()}( 1)?\\.pdf$`,
  );
  const sent = (await mockFiles()).filter((f) => pattern.test(f.path));
  expect(sent).toHaveLength(1);
  expect((await PDFDocument.load(await mockContent(sent[0]!.id))).getPageCount()).toBe(1);

  // Aleida asks for a fix: the form reopens with the saved answers; the SSN is typed again.
  await admin.goto(`/admin/clients/${forms.client}`);
  const item = admin.locator('li', { hasText: 'Dependent Card' }).first();
  await item.getByRole('button', { name: 'Needs redo' }).click();
  await item.getByLabel('What should the client fix?').fill('Please add your second dependent.');
  await item.getByLabel('Email the client').uncheck();
  await item.getByRole('button', { name: 'Send back for redo' }).click();
  await expect(admin.getByText('Redo: Please add your second dependent.')).toBeVisible();

  await fran.reload();
  await expect(fran.getByText('Please check this form and submit it again')).toBeVisible();
  await expect(
    fran.getByText('Social Security numbers and protected answers need to be entered again'),
  ).toBeVisible();
  await expect(fran.locator('#f-dependents-0-first_name')).toHaveValue('Robin');
  await expect(fran.locator('#f-dependents-0-relationship')).toHaveValue('Daughter');
  await expect(fran.locator('#f-dependents-0-ssn')).toHaveValue('');
  await fran.getByRole('button', { name: '+ Add another dependent' }).click();
  await fran.locator('#f-dependents-1-first_name').fill('Robbie');
  await fran.locator('#f-dependents-1-last_name').fill('Form');
  await fran.locator('#f-dependents-1-date_of_birth').fill('2018-09-15');
  // Submitting without the SSNs points at what is missing.
  await fran.getByRole('button', { name: 'Review and submit' }).click();
  await expect(fran.getByText('Some answers need attention.')).toBeVisible();
  for (const i of [0, 1]) {
    await fran.locator(`#f-dependents-${i}-ssn`).fill(FAKE_SSN);
    await fran.locator(`#f-dependents-${i}-ssn-confirm`).fill(FAKE_SSN);
  }
  await fran.getByRole('button', { name: 'Review and submit' }).click();
  await fran.getByRole('button', { name: 'Submit to Quail Hollow' }).click();
  await expect(fran.getByText('We received your form. It is locked now')).toBeVisible({
    timeout: 60_000,
  });
  await expect
    .poll(async () => (await mockFiles()).filter((f) => pattern.test(f.path)).length)
    .toBe(2);
  expect(await draftOf(forms.dependents!)).not.toContain('6789');
});

test('accepting a form clears the office rows and the draft; the audit log holds IDs only', async () => {
  await admin.goto(`/admin/clients/${forms.client}`);
  const item = admin.locator('li', { hasText: CHECKS_FORM }).first();
  await item.getByRole('button', { name: 'Accept' }).click();
  await expect(item.getByText('Accepted', { exact: true })).toBeVisible();
  // Its rows are gone, so it cannot be reopened; Aleida requests it again instead.
  await expect(item.getByRole('button', { name: 'Needs redo' })).toHaveCount(0);

  const [req] = await adminRest<{ status: string; form_prefill: unknown }[]>(
    `document_requests?select=status,form_prefill&id=eq.${forms.checks}`,
  );
  expect(req).toEqual({ status: 'accepted', form_prefill: null });
  expect(await draftOf(forms.checks!)).toBeNull();

  const audit = await adminRest<{ action: string; target_id: string; metadata: unknown }[]>(
    `audit_log?select=action,target_id,metadata&action=eq.form.draft_saved&order=id.desc&limit=50`,
  );
  expect(audit.map((a) => a.target_id)).toEqual(
    expect.arrayContaining([forms.checks, forms.dependents]),
  );
  const text = JSON.stringify(audit);
  for (const answer of ['Robin', 'Printer paper', '6789']) expect(text).not.toContain(answer);
});

// Businesses as their own accounts: Todd's business, shared with a business partner who
// sees only the business. Fake names only.
const BIZ = 'Sandbar Outfitters LLC';
const RILEY = { first: 'Riley', last: 'Partner', email: `riley.partner.${RUN}@example.com` };
const EIN = 'EIN Letter';
const biz: { id?: string; ein?: string; rileyRow?: string } = {};
let riley: Page;

test('Aleida adds a business to Todd with its own folder, requests and partner', async () => {
  await admin.goto(`/admin/clients/${ids.todd}`);
  await admin.getByText('Add a business', { exact: true }).click();
  await admin.getByLabel('Business name').fill(BIZ);
  await admin.getByLabel('Kind of business').selectOption('1065');
  // Todd, the main contact, is ticked by default.
  await expect(admin.getByRole('checkbox', { name: /Todd Test/ })).toBeChecked();
  await admin.getByRole('button', { name: 'Add business' }).click();
  await admin.waitForURL(/\/admin\/clients\/[0-9a-f-]{36}\?business_created=1$/);
  biz.id = /clients\/([0-9a-f-]{36})/.exec(admin.url())![1]!;
  await expect(admin.getByRole('heading', { name: BIZ })).toBeVisible();
  await expect(admin.getByRole('link', { name: 'Todd Test' })).toBeVisible();

  // Its folder goes under Todd's folder, in Businesses.
  await admin.getByRole('button', { name: 'Create folder' }).click();
  await expect(admin.locator('p', { hasText: 'Linked to' })).toContainText(
    `Test, Todd/Businesses/${BIZ}`,
  );

  // A business's requests are for the business without typing its name.
  await requestDocs(biz.id, [EIN]);
  biz.ein = (await requestIds(biz.id))[0]!.id;
  const [einRequest] = await adminRest<{ business_name: string }[]>(
    `document_requests?select=business_name&id=eq.${biz.ein}`,
  );
  expect(einRequest?.business_name).toBe(BIZ);

  // The business partner is added to the business only.
  await admin.getByText('Add someone', { exact: true }).click();
  await admin.getByLabel('First name').fill(RILEY.first);
  await admin.getByLabel('Last name').fill(RILEY.last);
  await admin.getByLabel('Their email').fill(RILEY.email);
  await admin.getByLabel('Email them an invite now').uncheck();
  await admin.getByRole('button', { name: 'Add person' }).click();
  await expect(admin.getByText(`${RILEY.first} can now see this account.`)).toBeVisible();

  const rows = await adminRest<{ id: string; client_id: string; role: string }[]>(
    `client_users?select=id,client_id,role&email=eq.${encodeURIComponent(RILEY.email)}&status=neq.removed`,
  );
  expect(rows.map((r) => r.client_id)).toEqual([biz.id]);
  biz.rileyRow = rows[0]!.id;
  const toddRows = await adminRest<{ client_id: string; role: string }[]>(
    `client_users?select=client_id,role&email=eq.${encodeURIComponent(TODD.email)}&status=neq.removed`,
  );
  expect(new Set(toddRows.map((r) => `${r.client_id}:${r.role}`))).toEqual(
    new Set([`${ids.todd}:primary`, `${biz.id}:primary`]),
  );

  // The household page lists the business and who sees what.
  await admin.goto(`/admin/clients/${ids.todd}`);
  await expect(admin.getByRole('link', { name: BIZ })).toBeVisible();
  await expect(admin.getByRole('checkbox', { name: `Riley Partner can see ${BIZ}` })).toBeChecked();
  await expect(
    admin.getByRole('checkbox', { name: 'Riley Partner can see Todd Test' }),
  ).not.toBeChecked();
});

test('Todd switches to the business, and its file is named after it and lands in its folder', async ({
  browser,
}) => {
  const page = await (await phoneContext(browser)).newPage();
  await signInWithPassword(page, TODD.email, TODD_NEW_PASSWORD, toddSecret);
  await expectSignedInAt(page, '/');
  const accounts = page.getByRole('navigation', { name: 'Your accounts' });
  await expect(accounts.getByRole('link', { name: /Todd Test/ })).toBeVisible();
  await accounts.getByRole('link', { name: new RegExp(BIZ) }).click();
  await page.waitForURL((u) => u.searchParams.get('account') === biz.id);
  await expect(page.getByText(`We need 1 document for ${BIZ}.`)).toBeVisible();
  const hrefs = await page
    .locator('a[href^="/request/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs).toEqual([`/request/${biz.ein}`]);

  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  await page.goto(`/request/${biz.ein}`);
  await expect(page.getByText(`For ${BIZ}`)).toBeVisible();
  await page.locator('input[type=file]:not([capture])').setInputFiles({
    name: 'ein.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  });
  await page.getByRole('button', { name: 'Send to Quail Hollow' }).click();
  await expect(page.getByText(`Thank you! We received your ${EIN}.`)).toBeVisible({
    timeout: 60_000,
  });
  const all = await mockFiles();
  expect(
    all.find(
      (f) =>
        f.path ===
        `Clients/Test, Todd/Businesses/${BIZ}/SandbarOutfittersLlc_EINLetter_${firmDate()}.pdf`,
    ),
    JSON.stringify(all.map((f) => f.path)),
  ).toBeTruthy();
  // Both the top link and the success button go back to the business's list.
  await expect(page.getByRole('link', { name: 'Back to my list', exact: true })).toHaveAttribute(
    'href',
    `/?account=${biz.id}`,
  );
  await expect(page.getByRole('link', { name: '← Back to my list' })).toHaveAttribute(
    'href',
    `/?account=${biz.id}`,
  );
  await page.context().close();
});

test('the business partner signs in with Google and sees only the business', async ({
  browser,
}) => {
  await setSsoIdentity('google', {
    email: RILEY.email,
    email_verified: true,
    name: 'Riley Partner',
  });
  const context = await phoneContext(browser);
  riley = await context.newPage();
  await riley.goto('/login');
  await riley.getByRole('button', { name: 'Sign in with Google' }).click();
  await expectSignedInAt(riley, '/');
  await expect(riley.getByRole('heading', { name: 'Hello, Riley' })).toBeVisible();
  await expect(riley.getByText(BIZ).first()).toBeVisible();
  await expect(riley.getByRole('navigation', { name: 'Your accounts' })).toHaveCount(0);
  const hrefs = await riley
    .locator('a[href^="/request/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs).toEqual([`/request/${biz.ein}`]);

  // Asking for Todd's own account or request shows nothing of it.
  await riley.goto(`/?account=${ids.todd}`);
  await expect(riley.locator(`a[href="/request/${ids.toddDl}"]`)).toHaveCount(0);
  const res = await riley.goto(`/request/${ids.toddBank}`);
  expect(res?.status()).toBe(404);

  // Row level security agrees, straight from the database API.
  const token = accessTokenFromCookies(await context.cookies());
  const clients = await clientRest(token, 'clients?select=id');
  expect(clients.body).toEqual([{ id: biz.id }]);
  const reqs = await clientRest(token, 'document_requests?select=id');
  expect(reqs.body).toEqual([{ id: biz.ein }]);
  const byId = await clientRest(token, `document_requests?select=id&id=eq.${ids.toddDl}`);
  expect(byId.body).toEqual([]);
});

test('Aleida views the portal as the partner and as Todd, read only and audited', async () => {
  await admin.goto(`/admin/clients/${biz.id}`);
  await admin.getByRole('link', { name: 'View as Riley' }).click();
  await admin.waitForURL(`**/admin/view-as/${biz.rileyRow}`);
  await expect(admin.getByText('Viewing as Riley Partner')).toBeVisible();
  await expect(admin.getByRole('heading', { name: 'Hello, Riley' })).toBeVisible();
  const hrefs = await admin
    .locator('main a[href*="/request/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs).toEqual([`/admin/view-as/${biz.rileyRow}/request/${biz.ein}`]);
  await admin.locator('main a[href*="/request/"]').first().click();
  await expect(admin.getByText('These are hidden while viewing as them.')).toBeVisible();
  await expect(admin.locator('input[type=file]')).toHaveCount(0);
  await expect(
    admin.getByRole('button', { name: /Send to Quail Hollow|Scan document/ }),
  ).toHaveCount(0);
  // A request that is not theirs is not shown.
  const other = await admin.goto(`/admin/view-as/${biz.rileyRow}/request/${ids.toddDl}`);
  expect(other?.status()).toBe(404);

  // Todd sees both accounts.
  const toddRow = (
    await adminRest<{ id: string }[]>(
      `client_users?select=id&client_id=eq.${ids.todd}&email=eq.${encodeURIComponent(TODD.email)}`,
    )
  )[0]!.id;
  await admin.goto(`/admin/view-as/${toddRow}`);
  const accounts = admin.getByRole('navigation', { name: 'Your accounts' });
  await expect(accounts.getByRole('link')).toHaveCount(2);
  await admin.getByRole('link', { name: 'Exit' }).click();
  await admin.waitForURL(`**/admin/clients/${ids.todd}`);

  const audit = await adminRest<{ target_id: string; metadata: Record<string, string> }[]>(
    'audit_log?select=target_id,metadata&action=eq.admin.viewed_as',
  );
  expect(audit.map((a) => a.target_id)).toEqual(expect.arrayContaining([biz.rileyRow, toddRow]));
  expect(audit.some((a) => a.metadata.request === biz.ein)).toBe(true);
});

test('unticking the partner in who sees what ends their access', async () => {
  await admin.goto(`/admin/clients/${ids.todd}`);
  await admin.getByRole('checkbox', { name: `Riley Partner can see ${BIZ}` }).uncheck();
  await admin.getByRole('button', { name: 'Save who sees what' }).click();
  await expect(admin.getByText('Saved: 0 added, 1 removed.')).toBeVisible();
  await riley.goto('/');
  await riley.waitForURL((u) => u.pathname === '/login');
  // Todd keeps both accounts.
  const toddRows = await adminRest<{ client_id: string }[]>(
    `client_users?select=client_id&email=eq.${encodeURIComponent(TODD.email)}&status=neq.removed`,
  );
  expect(toddRows).toHaveLength(2);
});

test('a corrected name shows everywhere the person has access, and follows the profile', async () => {
  const namesOf = async (email: string) =>
    (
      await adminRest<{ first_name: string; last_name: string }[]>(
        `client_users?select=first_name,last_name&email=eq.${encodeURIComponent(email)}&status=neq.removed`,
      )
    ).map((r) => `${r.first_name} ${r.last_name}`);

  // Edit name changes the person on both of Todd's accounts, and nothing else about them.
  await admin.goto(`/admin/clients/${biz.id}`);
  const person = admin.locator('li', { hasText: TODD.email });
  await person.getByText('Edit name', { exact: true }).click();
  await person.getByLabel('First name').fill('Terry');
  await person.getByLabel('Last name').fill('Tester');
  await person.getByRole('button', { name: 'Save name' }).click();
  await expect(person.getByText('Name saved.')).toBeVisible();
  await expect(person.getByText('Terry Tester', { exact: true })).toBeVisible();
  await expect(person.getByText('Main contact', { exact: true })).toBeVisible();
  expect(await namesOf(TODD.email)).toEqual(['Terry Tester', 'Terry Tester']);

  // Changing the name in a client's profile changes the person who signs in with that email.
  await admin.goto(`/admin/clients/${ids.sam}`);
  await admin.locator('#first_name').fill('Sidney');
  await admin.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => namesOf(SAM.email)).toEqual([`Sidney ${SAM.last}`]);

  // Todd's person is now named differently from Todd's profile, so the profile leaves it alone.
  await admin.goto(`/admin/clients/${ids.todd}`);
  await admin.locator('#first_name').fill('Theo');
  await admin.getByRole('button', { name: 'Save changes' }).click();
  await expect(admin.getByRole('heading', { name: `Theo ${TODD.last}` })).toBeVisible();
  expect(await namesOf(TODD.email)).toEqual(['Terry Tester', 'Terry Tester']);
});

test('linking a folder another client has says which client has it', async () => {
  await admin.goto('/admin/clients/new');
  await admin.getByLabel('First name', { exact: true }).fill('Casey');
  await admin.getByLabel('Last name', { exact: true }).fill('Sample');
  await admin.getByLabel('Email', { exact: true }).fill(`casey.sample.${RUN}@example.com`);
  await admin.getByRole('button', { name: 'Add client' }).click();
  await admin.waitForURL(/\?created=1/);
  await admin.getByRole('button', { name: `${SAM.last}, ${SAM.first}`, exact: true }).click();
  await admin.getByRole('button', { name: 'Link this folder' }).click();
  await expect(
    admin.getByText(`That folder is already linked to Sidney ${SAM.last}.`),
  ).toBeVisible();
});

test('no file bytes, sign-in codes or upload links are stored', async () => {
  const tables = [
    'audit_log',
    'uploads',
    'document_requests',
    'clients',
    'client_users',
    'form_drafts',
  ];
  const dump = JSON.stringify(
    await Promise.all(tables.map((t) => adminRest<unknown[]>(`${t}?select=*&limit=1000`))),
  );
  expect(dump).not.toContain(`${GRAPH_MOCK}/upload/`);
  // A stored code would be a string value ("123456"); bare digits also occur in timestamps.
  for (const code of codes) expect(dump).not.toContain(`"${code}"`);
  // Nor the authenticator key or a password.
  expect(dump).not.toContain(toddSecret);
  expect(dump).not.toContain(TODD_PASSWORD);
  // Nor a Social Security number typed into a form (only the PDF in SharePoint has it).
  expect(dump).not.toContain(FAKE_SSN);
  expect(dump).not.toContain('"123456789"');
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
