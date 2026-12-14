import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildFormPdf, pdfSafe } from '@/lib/forms/pdf';
import { STARTER_FORMS, initialValues, parseFormSchema } from '@/lib/forms/schema';

const root = join(import.meta.dirname, '..', '..');
const logoPng = new Uint8Array(readFileSync(join(root, 'public', 'brand', 'logo-horizontal.png')));

function schemaOf(raw: unknown) {
  const parsed = parseFormSchema(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.schema;
}

/** All the text drawn on the pages, from the raw content streams (Helvetica writes hex strings). */
async function pageText(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const { inflateSync } = await import('node:zlib');
  let text = '';
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    if (!contents) continue;
    const streams = 'asArray' in contents ? contents.asArray() : [contents];
    for (const ref of streams) {
      const stream = doc.context.lookup(ref) as unknown as { contents: Uint8Array };
      let raw: Buffer;
      try {
        raw = inflateSync(stream.contents);
      } catch {
        raw = Buffer.from(stream.contents);
      }
      for (const m of raw.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g))
        text += Buffer.from(m[1]!, 'hex').toString('latin1') + '\n';
    }
  }
  return text;
}

describe('buildFormPdf', () => {
  it('builds a valid one-page Dependent Card with the real logo', async () => {
    const schema = schemaOf(STARTER_FORMS.dependents);
    const { bytes, pageCount } = await buildFormPdf({
      schema,
      values: {
        dependents: [
          {
            first_name: 'Robin',
            middle_name: '',
            last_name: 'Sample',
            date_of_birth: '2015-04-01',
            ssn: '123-45-6789',
            relationship: 'Daughter',
          },
        ],
        certify: 'yes',
      },
      title: 'Dependent Card',
      clientName: 'Todd Test',
      taxYear: 2026,
      submittedBy: 'Todd Test',
      submittedAt: new Date('2026-12-14T15:00:00Z'),
      logoPng,
    });
    expect(pageCount).toBe(1);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toBe('Dependent Card');
    const text = await pageText(bytes);
    expect(text).toContain('Dependent 1');
    expect(text).toContain('Robin');
    expect(text).toContain('04/01/2015');
    expect(text).toContain('Tax year: 2026');
    expect(text).toContain('[X] The information above is true');
    expect(text).toContain('Confidential - Dependent Card - Page 1 of 1');
  });

  it('spreads a long check register over several pages with a footer on each', async () => {
    const schema = schemaOf(STARTER_FORMS.check_register);
    const prefill = {
      checks: Array.from({ length: 120 }, (_, i) => ({
        check_number: String(1001 + i),
        date: '2026-01-05',
        amount: '125.50',
      })),
    };
    const values = initialValues(schema, prefill);
    for (const row of values.checks as Record<string, string>[]) {
      row.paid_to = 'Sample Office Supply Co.';
      row.purpose = 'Printer paper and toner for the front desk';
    }
    const { bytes, pageCount } = await buildFormPdf({
      schema,
      values,
      title: 'Check Register',
      clientName: 'Sam Sample',
      businessName: 'Sample Widgets LLC',
      submittedBy: 'Sam Sample',
      submittedAt: new Date('2026-12-14T15:00:00Z'),
      logoPng: null,
    });
    expect(pageCount).toBeGreaterThan(2);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(pageCount);
    const text = await pageText(bytes);
    expect(text).toContain(`Page ${pageCount} of ${pageCount}`);
    expect(text).toContain('1120');
    expect(text).toContain('$125.50');
    expect(text).toContain('Business: Sample Widgets LLC');
    // The table header repeats on each page.
    expect(text.match(/Paid to/g)?.length).toBeGreaterThanOrEqual(pageCount);
  });

  it('marks a sample from the form builder', async () => {
    const { bytes } = await buildFormPdf({
      schema: schemaOf(STARTER_FORMS.dependents),
      values: initialValues(schemaOf(STARTER_FORMS.dependents)),
      title: 'Dependent Card',
      clientName: 'Sample Client',
      submittedBy: 'Sample Client',
      submittedAt: new Date('2026-12-14T15:00:00Z'),
      sample: true,
    });
    expect(await pageText(bytes)).toContain('Dependent Card (sample)');
  });
});

describe('pdfSafe', () => {
  it('keeps Latin-1 letters and replaces what Helvetica cannot draw', () => {
    expect(pdfSafe('José “Pepe” Núñez – café…')).toBe('José "Pepe" Núñez - café...');
    expect(pdfSafe('Emoji 😀')).toBe('Emoji ?');
  });
});
