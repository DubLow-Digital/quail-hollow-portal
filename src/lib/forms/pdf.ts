import type { PDFDocument, PDFFont, PDFImage, PDFPage, RGB } from 'pdf-lib';
import {
  displayValue,
  groupBounds,
  type FormRow,
  type FormSchema,
  type FormValues,
  type SimpleField,
  type TableField,
} from './schema';

/**
 * Builds the PDF of a submitted form, in the browser, with pdf-lib (US Letter, Helvetica).
 * The answers never go to our server: this PDF is sent straight to the client's folder
 * through the normal upload path. pdf-lib is loaded on demand.
 */

export interface FormPdfInput {
  schema: FormSchema;
  values: FormValues;
  title: string;
  clientName: string;
  businessName?: string | null;
  taxYear?: number | null;
  submittedBy: string;
  submittedAt: Date;
  /** Quail Hollow's real logo (public/brand/logo-horizontal.png), never redrawn. */
  logoPng?: Uint8Array | null;
  /** A sample from the form builder's preview. */
  sample?: boolean;
}

export const LOGO_PATH = '/brand/logo-horizontal.png';

/** Fetches the logo file for the PDF header (browser only). */
export async function loadLogo(): Promise<Uint8Array | null> {
  try {
    const res = await fetch(LOGO_PATH, { cache: 'force-cache' });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

const REPLACEMENTS: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '–': '-',
  '—': '-',
  '‒': '-',
  '−': '-',
  '…': '...',
  '•': '*',
  '\u00A0': ' ', // no-break space
  '\u2009': ' ', // thin space
  '\u200B': '', // zero-width space
  '\t': ' ',
  '→': '->',
};

/**
 * Text the standard Helvetica font can draw: Latin-1 letters stay (é, ñ, ü), curly quotes
 * and dashes become plain ones, accents outside Latin-1 are dropped, anything else is "?".
 */
export function pdfSafe(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFC')) {
    if (ch in REPLACEMENTS) {
      out += REPLACEMENTS[ch];
      continue;
    }
    const code = ch.codePointAt(0)!;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff)) {
      out += ch;
      continue;
    }
    if (code < 0x20) continue;
    const base = ch.normalize('NFKD').replace(/[̀-ͯ]/g, '');
    out += [...base].every((c) => {
      const n = c.codePointAt(0)!;
      return (n >= 0x20 && n <= 0x7e) || (n >= 0xa1 && n <= 0xff);
    })
      ? base
      : '?';
  }
  return out;
}

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 54;
const BOTTOM = 60;
const WIDTH = PAGE_W - MARGIN * 2;
const LABEL_W = 180;

/** Splits text into lines that fit `width` at `size`, breaking long words if needed. */
export function wrapText(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const para of pdfSafe(text).split(/\r?\n/)) {
    const words = para.split(/ +/);
    let line = '';
    for (let word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= width) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      while (font.widthOfTextAtSize(word, size) > width && word.length > 1) {
        let cut = word.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > width) cut--;
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

function firmDateTime(date: Date): string {
  const text = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  return `${text} ET`;
}

class Writer {
  page!: PDFPage;
  y = 0;
  pages: PDFPage[] = [];
  constructor(
    private doc: PDFDocument,
    public font: PDFFont,
    public bold: PDFFont,
    public ink: RGB,
    public muted: RGB,
    public line: RGB,
    public shade: RGB,
  ) {
    this.newPage();
  }

  newPage() {
    this.page = this.doc.addPage([PAGE_W, PAGE_H]);
    this.pages.push(this.page);
    this.y = PAGE_H - MARGIN;
  }

  /** Starts a new page unless `height` points still fit on this one. */
  ensure(height: number): boolean {
    if (this.y - height >= BOTTOM) return false;
    this.newPage();
    return true;
  }

  text(text: string, x: number, size: number, opts: { bold?: boolean; color?: RGB } = {}) {
    this.page.drawText(pdfSafe(text), {
      x,
      y: this.y - size,
      size,
      font: opts.bold ? this.bold : this.font,
      color: opts.color ?? this.ink,
    });
  }

  paragraph(text: string, size: number, opts: { bold?: boolean; color?: RGB; x?: number } = {}) {
    const x = opts.x ?? MARGIN;
    const lead = size * 1.35;
    for (const line of wrapText(
      text,
      opts.bold ? this.bold : this.font,
      size,
      PAGE_W - MARGIN - x,
    )) {
      this.ensure(lead);
      this.text(line, x, size, opts);
      this.y -= lead;
    }
  }

  rule(gap = 8) {
    this.y -= gap / 2;
    this.page.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: PAGE_W - MARGIN, y: this.y },
      thickness: 0.75,
      color: this.line,
    });
    this.y -= gap / 2;
  }

  /** A label on the left and the answer wrapped on the right. */
  pair(label: string, value: string, indent = 0) {
    const size = 10;
    const lead = size * 1.4;
    const labelLines = wrapText(label, this.bold, size - 1, LABEL_W - 10 - indent);
    const valueLines = wrapText(value || '(blank)', this.font, size, WIDTH - LABEL_W);
    const rows = Math.max(labelLines.length, valueLines.length);
    if (rows * lead <= PAGE_H - MARGIN - BOTTOM) this.ensure(rows * lead + 4);
    for (let i = 0; i < rows; i++) {
      this.ensure(lead);
      if (labelLines[i])
        this.text(labelLines[i]!, MARGIN + indent, size - 1, { bold: true, color: this.muted });
      if (valueLines[i])
        this.text(valueLines[i]!, MARGIN + LABEL_W, size, { color: value ? this.ink : this.muted });
      this.y -= lead;
    }
    this.y -= 4;
  }
}

function simpleValue(field: SimpleField, value: string | undefined): string {
  return displayValue(field.type, value);
}

function drawSimple(w: Writer, field: SimpleField, value: string | undefined, indent = 0) {
  if (field.type === 'info') {
    w.y -= 4;
    w.paragraph(field.label, 12, { bold: true, x: MARGIN + indent });
    if (field.help) w.paragraph(field.help, 10, { color: w.muted, x: MARGIN + indent });
    w.y -= 4;
    return;
  }
  if (field.type === 'certify') {
    const mark = value === 'yes' ? '[X]' : '[  ]';
    w.y -= 2;
    w.paragraph(`${mark} ${field.label}`, 10, { x: MARGIN + indent });
    w.y -= 4;
    return;
  }
  w.pair(field.label, simpleValue(field, value), indent);
}

function columnWidths(table: TableField, rows: FormRow[], font: PDFFont, bold: PDFFont): number[] {
  const size = 9;
  const natural = table.columns.map((c) => {
    let longest = bold.widthOfTextAtSize(pdfSafe(c.label), size);
    for (const row of rows.slice(0, 200)) {
      const t = pdfSafe(displayValue(c.type, row[c.id]));
      longest = Math.max(longest, font.widthOfTextAtSize(t, size));
    }
    return Math.max(longest + 10, 40);
  });
  const total = natural.reduce((a, b) => a + b, 0);
  if (total <= WIDTH) return natural.map((n) => (n / total) * WIDTH);
  // Narrow columns (dates, amounts) keep their full width; wide ones share what is left.
  const widths: (number | null)[] = natural.map(() => null);
  let left = WIDTH;
  let open = natural.length;
  for (let changed = true; changed && open > 0;) {
    changed = false;
    const share = left / open;
    natural.forEach((n, i) => {
      if (widths[i] === null && n <= share) {
        widths[i] = n;
        left -= n;
        open--;
        changed = true;
      }
    });
  }
  return widths.map((w) => w ?? left / open);
}

function drawTable(w: Writer, table: TableField, rows: FormRow[]) {
  const size = 9;
  const lead = size * 1.3;
  const pad = 4;
  const widths = columnWidths(table, rows, w.font, w.bold);

  const cellLines = (texts: string[], font: PDFFont) =>
    texts.map((t, i) => wrapText(t, font, size, widths[i]! - pad * 2));

  const drawRow = (lines: string[][], header: boolean) => {
    const height = Math.max(...lines.map((l) => l.length)) * lead + pad * 2;
    const top = w.y;
    if (header)
      w.page.drawRectangle({ x: MARGIN, y: top - height, width: WIDTH, height, color: w.shade });
    let x = MARGIN;
    lines.forEach((cell, i) => {
      cell.forEach((line, j) => {
        w.page.drawText(line, {
          x: x + pad,
          y: top - pad - size - j * lead,
          size,
          font: header ? w.bold : w.font,
          color: w.ink,
        });
      });
      x += widths[i]!;
    });
    w.page.drawLine({
      start: { x: MARGIN, y: top - height },
      end: { x: PAGE_W - MARGIN, y: top - height },
      thickness: 0.5,
      color: w.line,
    });
    w.y -= height;
    return height;
  };

  const headerLines = cellLines(
    table.columns.map((c) => c.label),
    w.bold,
  );
  const headerHeight = Math.max(...headerLines.map((l) => l.length)) * lead + pad * 2;
  const header = () => drawRow(headerLines, true);

  w.ensure(headerHeight + lead * 2 + pad * 2);
  header();
  if (rows.length === 0) {
    w.paragraph('(no rows)', 9, { color: w.muted, x: MARGIN + pad });
    return;
  }
  rows.forEach((row) => {
    const lines = cellLines(
      table.columns.map((c) => displayValue(c.type, row[c.id])),
      w.font,
    );
    const height = Math.max(...lines.map((l) => l.length)) * lead + pad * 2;
    if (w.ensure(height)) header();
    drawRow(lines, false);
  });
}

export async function buildFormPdf(
  input: FormPdfInput,
): Promise<{ bytes: Uint8Array; pageCount: number }> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const title = pdfSafe(input.title);
  doc.setTitle(title);
  doc.setAuthor('Quail Hollow Accounting Services');
  doc.setProducer('Quail Hollow client portal');
  doc.setCreator('Quail Hollow client portal');
  doc.setCreationDate(input.submittedAt);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(
    doc,
    font,
    bold,
    rgb(0.2, 0.157, 0.118), // brand-900
    rgb(0.357, 0.278, 0.204), // brand-700
    rgb(0.8, 0.76, 0.7),
    rgb(0.925, 0.886, 0.824), // brand-100
  );

  let logo: PDFImage | null = null;
  if (input.logoPng) {
    try {
      logo = await doc.embedPng(input.logoPng);
    } catch {
      logo = null;
    }
  }
  if (logo) {
    const height = 40;
    const width = (logo.width / logo.height) * height;
    w.page.drawImage(logo, { x: MARGIN, y: w.y - height, width, height });
    w.y -= height + 18;
  }

  w.paragraph(input.sample ? `${input.title} (sample)` : input.title, 18, { bold: true });
  w.y -= 2;
  w.paragraph(`Client: ${input.clientName}`, 10);
  if (input.businessName) w.paragraph(`Business: ${input.businessName}`, 10);
  if (input.taxYear) w.paragraph(`Tax year: ${input.taxYear}`, 10);
  w.paragraph(`Submitted ${firmDateTime(input.submittedAt)} by ${input.submittedBy}`, 10, {
    color: w.muted,
  });
  w.rule(16);

  for (const field of input.schema.fields) {
    const value = input.values[field.id];
    if (field.type === 'group') {
      const items = Array.isArray(value) ? value : [];
      w.ensure(40);
      w.y -= 4;
      w.paragraph(field.label, 13, { bold: true });
      if (field.help) w.paragraph(field.help, 9, { color: w.muted });
      w.y -= 4;
      const { max } = groupBounds(field);
      items.slice(0, max).forEach((item, i) => {
        if (field.repeat) {
          w.ensure(50);
          w.paragraph(`${field.itemLabel || 'Item'} ${i + 1}`, 11, { bold: true, x: MARGIN + 8 });
          w.y -= 2;
        }
        for (const sub of field.fields) drawSimple(w, sub, item[sub.id], 8);
        w.y -= 6;
      });
      if (items.length === 0) w.paragraph('(none)', 10, { color: w.muted, x: MARGIN + 8 });
      w.y -= 4;
    } else if (field.type === 'table') {
      const rows = Array.isArray(value) ? value : [];
      w.ensure(50);
      w.y -= 4;
      w.paragraph(field.label, 13, { bold: true });
      if (field.help) w.paragraph(field.help, 9, { color: w.muted });
      w.y -= 4;
      drawTable(w, field, rows);
      w.y -= 12;
    } else {
      drawSimple(w, field, typeof value === 'string' ? value : '');
    }
  }

  const total = w.pages.length;
  w.pages.forEach((page, i) => {
    const footer = `Confidential - ${title} - Page ${i + 1} of ${total}`;
    const size = 8;
    page.drawText(pdfSafe(footer), {
      x: (PAGE_W - font.widthOfTextAtSize(pdfSafe(footer), size)) / 2,
      y: 30,
      size,
      font,
      color: rgb(0.45, 0.42, 0.38),
    });
  });

  return { bytes: await doc.save({ useObjectStreams: true }), pageCount: total };
}
