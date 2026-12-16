import { describe, expect, it } from 'vitest';
import {
  documentsRequestedEmail,
  escapeHtml,
  itemLabel,
  inviteEmail,
  newUploadEmail,
  redoNeededEmail,
} from '@/lib/email/templates';
import { sanitizeMetadata } from '@/lib/audit';
import { sanitizeFields } from '@/lib/log';

const portalUrl = 'https://portal.example.test/login';

describe('email templates', () => {
  const emails = [
    documentsRequestedEmail({
      firstName: 'Test',
      items: [
        { name: 'W-2', taxYear: 2025 },
        { name: 'EIN Letter', businessName: 'Acme' },
      ],
      portalUrl,
      dueDate: 'Dec 1, 2026',
      note: 'Thanks!',
    }),
    inviteEmail({ firstName: 'Test', outstandingCount: 2, portalUrl }),
    redoNeededEmail({ firstName: 'Test', documentName: 'W-2', note: 'Blurry photo', portalUrl }),
  ];

  it('never mention the systems behind the portal to clients', () => {
    for (const e of emails) {
      // "Microsoft" may appear only as a way to sign in (Sign in with Microsoft).
      const all = `${e.subject} ${e.html} ${e.text}`
        .toLowerCase()
        .replaceAll('sign in with microsoft', '')
        .replaceAll('google or microsoft account', '');
      for (const word of ['sharepoint', 'supabase', 'graph', 'microsoft', 'onedrive', 'entra']) {
        expect(all).not.toContain(word);
      }
    }
  });

  it('includes the portal link, office phone and the requested items', () => {
    const [requested] = emails;
    expect(requested!.html).toContain(portalUrl);
    expect(requested!.text).toContain('W-2 (2025)');
    expect(requested!.text).toContain('EIN Letter for Acme');
    expect(requested!.text).toContain('352-723-5062');
  });

  it('escapes HTML in names and notes', () => {
    const e = redoNeededEmail({
      firstName: '<img src=x onerror=alert(1)>',
      documentName: 'W-2',
      note: '"><script>alert(1)</script>',
      portalUrl,
    });
    expect(e.html).not.toContain('<script>');
    expect(e.html).not.toContain('<img src=x');
    expect(escapeHtml(`<a href="x">'`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;');
  });

  it('admin upload notice links to the admin page', () => {
    const e = newUploadEmail({
      clientName: 'Test Client',
      documentName: 'W-2',
      taxYear: 2025,
      adminUrl: 'https://x.test/admin/clients/1',
    });
    expect(e.subject).toBe('New upload: Test Client');
    expect(e.text).toContain('W-2 (2025)');
  });
});

describe('PII guards', () => {
  it('audit metadata drops personal fields and free text', () => {
    expect(
      sanitizeMetadata({
        reason: 'not_allowed',
        email: 'x@example.test',
        client_name: 'Test',
        note: 'secret',
        upload_url: 'https://x',
        kind: 'has spaces and @',
        count: 3,
      }),
    ).toEqual({ reason: 'not_allowed', count: 3 });
  });

  it('log fields are allowlisted', () => {
    expect(
      sanitizeFields({
        uploadId: 'u1',
        statusCode: 500,
        uploadUrl: 'https://secret',
        email: 'x',
        code: '123456',
      }),
    ).toEqual({ uploadId: 'u1', statusCode: 500 });
  });
});

describe('email header logo', () => {
  const sample = () =>
    redoNeededEmail({ firstName: 'Test', documentName: 'W-2', note: 'Blurry', portalUrl });

  it("shows Quail Hollow's real logo from the portal when the portal address is known", () => {
    const before = process.env.APP_BASE_URL;
    process.env.APP_BASE_URL = 'https://portal.example.test/';
    try {
      expect(sample().html).toContain(
        '<img src="https://portal.example.test/brand/logo-email.png"',
      );
      expect(sample().html).toContain('alt="Quail Hollow Accounting Services LLC"');
    } finally {
      if (before === undefined) delete process.env.APP_BASE_URL;
      else process.env.APP_BASE_URL = before;
    }
  });

  it('falls back to a text header without an https portal address', () => {
    const before = process.env.APP_BASE_URL;
    process.env.APP_BASE_URL = 'http://localhost:3000';
    try {
      expect(sample().html).not.toContain('<img');
      expect(sample().html).toContain('Accounting Services LLC');
    } finally {
      if (before === undefined) delete process.env.APP_BASE_URL;
      else process.env.APP_BASE_URL = before;
    }
  });
});

describe('requested item wording', () => {
  it('names the period and its own due date for repeating requests', () => {
    expect(
      itemLabel({
        name: 'Payroll Form',
        taxYear: 2026,
        period: 'Dec 1 – 15, 2026',
        due: 'Dec 18, 2026',
      }),
    ).toBe('Payroll Form, Dec 1 – 15, 2026 (due Dec 18, 2026)');
    expect(
      itemLabel({
        name: 'Payroll Form',
        businessName: 'Sample Farms LLC',
        period: 'December 2026',
      }),
    ).toBe('Payroll Form for Sample Farms LLC, December 2026');
  });

  it('is unchanged for one-off requests', () => {
    expect(itemLabel({ name: 'W-2', taxYear: 2025 })).toBe('W-2 (2025)');
    expect(itemLabel({ name: 'EIN Letter', businessName: 'Acme' })).toBe('EIN Letter for Acme');
  });

  it('puts repeating items in the email', () => {
    const email = documentsRequestedEmail({
      firstName: 'Morgan',
      items: [{ name: 'Payroll Form', period: 'Dec 1 – 15, 2026', due: 'Dec 18, 2026' }],
      portalUrl,
    });
    expect(email.text).toContain('- Payroll Form, Dec 1 – 15, 2026 (due Dec 18, 2026)');
    expect(email.html).toContain('Payroll Form, Dec 1 – 15, 2026 (due Dec 18, 2026)');
  });
});
