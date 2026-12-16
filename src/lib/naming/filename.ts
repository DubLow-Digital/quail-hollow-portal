/**
 * Builds Quail Hollow's final filenames from a per-document-type template.
 *
 * Default: {FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{PeriodOrDate}.{ext}
 *   -> JSmith_DriversLicense_2026-11-12.pdf     (the day it was sent)
 *   -> JSmith_FederalReturn_2025_2026-11-12.pdf
 *   -> JSmith_PayrollForm_2026-12-01to15.pdf    (the period a repeating request covers)
 *   -> JSmith_PayrollForm2_2026-12.pdf          (the second repeating payroll form, December)
 *
 * Names stay short because the office opens these files through OneDrive on Windows, where
 * the whole path (sync folder, client folder, subfolders and file name) must fit in 260
 * characters. When a name is too long for its folder, last names, business names and
 * document slugs are shortened a word at a time; dates, years, numbers and the extension
 * are never cut.
 *
 * Grammar: literal characters [A-Za-z0-9_-], tokens in {Braces}, and optional groups in
 * [brackets] that are dropped unless every token inside has a value. Templates must end
 * with ".{ext}". The client never influences the filename except through their own name
 * on file, which is normalized here.
 */

import { periodFilenamePart } from '@/lib/recurring/schedule';

export const DEFAULT_NAMING_TEMPLATE =
  '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{PeriodOrDate}.{ext}';

/** Earlier defaults. Document types still using one are moved to the current default. */
export const EARLIER_DEFAULT_NAMING_TEMPLATES = [
  '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{YYYY-MM-DD}.{ext}',
  '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}][_{Period}]_{YYYY-MM-DD}.{ext}',
] as const;

export const NAMING_TOKENS = [
  'FirstInitial',
  'FirstName',
  'LastName',
  'DocSlug',
  'TaxYear',
  'Business',
  'PeriodOrDate',
  'Period',
  'YYYY-MM-DD',
  'ext',
] as const;

export type NamingToken = (typeof NAMING_TOKENS)[number];

const TOKEN_SET: ReadonlySet<string> = new Set(NAMING_TOKENS);
const MAX_STEM_LENGTH = 150;
export const FIRM_TIME_ZONE = 'America/New_York';

/** Longest file name the portal writes, extension included. */
export const MAX_FILENAME_LENGTH = 80;
/** A deep folder never squeezes a file name below this. */
export const MIN_FILENAME_LENGTH = 40;
/**
 * Characters for the client folder, its subfolders and the file name together. Windows
 * stops at 260 for the whole path, and the OneDrive sync folder plus the folder that holds
 * the client folders ("C:\Users\...\Quail Hollow ... - Documents\Clients\") take about
 * 90 to 120 of them.
 */
export const PATH_BUDGET_BELOW_CLIENT_ROOT = 140;

/** How long a file name may be in this folder (relative to the client root). */
export function filenameBudget(folderPath: string): number {
  const room = PATH_BUDGET_BELOW_CLIENT_ROOT - folderPath.length - 1;
  return Math.max(MIN_FILENAME_LENGTH, Math.min(MAX_FILENAME_LENGTH, room));
}

/** The shortest each name part may become. Dates, years and numbers never shrink. */
const SHRINK_FLOOR: Partial<Record<NamingToken, number>> = {
  Business: 10,
  LastName: 8,
  DocSlug: 8,
  FirstName: 4,
};

export interface NamingInput {
  firstName: string;
  lastName: string;
  docSlug: string;
  taxYear?: number | null | undefined;
  businessName?: string | null | undefined;
  /** A repeating request's period (calendar dates, YYYY-MM-DD). */
  period?: { start: string; end: string } | null | undefined;
  /**
   * The number of a repeating request when an account has several for the same document
   * ("Payroll Form 2"). Added to the document slug: PayrollForm2, W2-2.
   */
  series?: number | null | undefined;
  extension: string;
  date: Date;
}

export interface NamingOptions {
  /** Longest name allowed, extension included (see filenameBudget). */
  maxLength?: number;
}

type Part = { kind: 'text'; value: string } | { kind: 'token'; name: NamingToken };
type Node = Part | { kind: 'optional'; parts: Part[] };

export class NamingTemplateError extends Error {}

function parse(template: string): Node[] {
  const nodes: Node[] = [];
  let current: Part[] | null = null;
  let i = 0;
  const push = (part: Part) => (current ? current.push(part) : nodes.push(part));

  while (i < template.length) {
    const ch = template[i]!;
    if (ch === '[') {
      if (current) throw new NamingTemplateError('Optional groups cannot be nested.');
      current = [];
      i++;
    } else if (ch === ']') {
      if (!current) throw new NamingTemplateError('Unmatched "]".');
      if (!current.some((p) => p.kind === 'token')) {
        throw new NamingTemplateError('Optional groups must contain a token.');
      }
      nodes.push({ kind: 'optional', parts: current });
      current = null;
      i++;
    } else if (ch === '{') {
      const end = template.indexOf('}', i);
      if (end === -1) throw new NamingTemplateError('Unclosed "{".');
      const name = template.slice(i + 1, end);
      if (!TOKEN_SET.has(name)) throw new NamingTemplateError(`Unknown token {${name}}.`);
      push({ kind: 'token', name: name as NamingToken });
      i = end + 1;
    } else if (/[A-Za-z0-9_.-]/.test(ch)) {
      push({ kind: 'text', value: ch });
      i++;
    } else {
      throw new NamingTemplateError(`Character "${ch}" is not allowed in a filename template.`);
    }
  }
  if (current) throw new NamingTemplateError('Unclosed "[".');
  return nodes;
}

/** Throws NamingTemplateError with a readable message when the template is unusable. */
export function validateNamingTemplate(template: string): void {
  if (template.length === 0 || template.length > 200) {
    throw new NamingTemplateError('Template must be between 1 and 200 characters.');
  }
  if (!template.endsWith('.{ext}')) {
    throw new NamingTemplateError('Template must end with ".{ext}".');
  }
  const stem = template.slice(0, -'.{ext}'.length);
  if (stem.includes('.'))
    throw new NamingTemplateError('Only the final ".{ext}" may contain a dot.');
  if (stem.includes('{ext}')) throw new NamingTemplateError('{ext} may only appear at the end.');
  const nodes = parse(stem);
  const hasToken = nodes.some((n) => n.kind === 'token' || n.kind === 'optional');
  if (!hasToken) throw new NamingTemplateError('Template must use at least one token.');
}

/** Strips accents, then anything outside letters, digits, hyphen and underscore. */
export function cleanFilenamePart(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^A-Za-z0-9_-]+/g, '');
}

/**
 * Title-cases a personal name for filenames: "smith" -> "Smith", "SMITH" -> "Smith",
 * "McDonald" stays "McDonald", "o'brien" -> "OBrien", "de la cruz" -> "DeLaCruz",
 * "smith-jones" -> "Smith-Jones". Accents are removed ("Peña" -> "Pena").
 */
export function titleCaseName(value: string): string {
  const ascii = value.normalize('NFKD').replace(/\p{M}+/gu, '');
  return ascii
    .split('-')
    .map((hyphenPart) =>
      hyphenPart
        .split(/[\s'’`.]+/)
        .filter(Boolean)
        .map((word) => {
          const letters = word.replace(/[^A-Za-z0-9]/g, '');
          if (!letters) return '';
          const isUniformCase =
            letters === letters.toLowerCase() || letters === letters.toUpperCase();
          const rest = isUniformCase ? letters.slice(1).toLowerCase() : letters.slice(1);
          return letters[0]!.toUpperCase() + rest;
        })
        .join(''),
    )
    .filter(Boolean)
    .join('-');
}

/** YYYY-MM-DD for the given instant in the firm's time zone (Ocala, Florida). */
export function firmDateStamp(date: Date, timeZone = FIRM_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function isPeriod(period: NamingInput['period']): period is { start: string; end: string } {
  return Boolean(
    period &&
    /^\d{4}-\d{2}-\d{2}$/.test(period.start) &&
    /^\d{4}-\d{2}-\d{2}$/.test(period.end) &&
    period.start <= period.end,
  );
}

function tokenValues(input: NamingInput): Record<NamingToken, string> {
  const first = titleCaseName(input.firstName);
  const last = titleCaseName(input.lastName);
  const year =
    input.taxYear !== null && input.taxYear !== undefined && Number.isInteger(input.taxYear)
      ? String(input.taxYear)
      : '';
  const period = isPeriod(input.period)
    ? periodFilenamePart(input.period.start, input.period.end)
    : '';
  return {
    FirstInitial: first
      .replace(/[^A-Za-z0-9]/g, '')
      .charAt(0)
      .toUpperCase(),
    FirstName: cleanFilenamePart(first),
    LastName: cleanFilenamePart(last),
    DocSlug: cleanFilenamePart(input.docSlug),
    TaxYear: /^\d{4}$/.test(year) ? year : '',
    Business: cleanFilenamePart(titleCaseName(input.businessName ?? '')),
    PeriodOrDate: period || firmDateStamp(input.date),
    Period: period,
    'YYYY-MM-DD': firmDateStamp(input.date),
    ext: input.extension,
  };
}

/** "PayrollForm" + 2 -> "PayrollForm2"; a slug ending in a digit gets a hyphen: "W2-2". */
function seriesSuffix(slug: string, series: number | null | undefined): string {
  if (!series || !Number.isInteger(series) || series < 1 || series > 99) return '';
  return /[0-9]$/.test(slug) ? `-${series}` : String(series);
}

/** Where the last word starts: "RiverGlidesBoat" -> 11, "Smith-Jones" -> 5, "EINLetter" -> 3. */
function lastWordStart(value: string): number {
  for (let i = value.length - 1; i > 0; i--) {
    const prev = value[i - 1]!;
    const ch = value[i]!;
    if (prev === '-' || prev === '_') return i - 1;
    if (/[A-Z]/.test(ch) && /[a-z0-9]/.test(prev)) return i;
    if (/[0-9]/.test(ch) && /[A-Za-z]/.test(prev)) return i;
    if (/[A-Z]/.test(prev) && /[A-Z]/.test(ch) && /[a-z]/.test(value[i + 1] ?? '')) return i;
  }
  return 0;
}

/** One step shorter: drop the last word (and a dangling "And"), else the last letter. */
function shorten(value: string, floor: number): string {
  const cut = value
    .slice(0, lastWordStart(value))
    .replace(/[-_]+$/, '')
    .replace(/([a-z0-9])(?:And|Of|The|For)$/, '$1');
  if (cut.length >= floor) return cut;
  return value.slice(0, Math.max(floor, value.length - 1)).replace(/[-_]+$/, '');
}

function tidy(stem: string): string {
  return cleanFilenamePart(stem)
    .replace(/_{2,}/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/[-_]{2,}/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
}

export function buildFilename(
  template: string,
  input: NamingInput,
  options: NamingOptions = {},
): string {
  validateNamingTemplate(template);
  const ext = input.extension.toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) throw new NamingTemplateError('Invalid file extension.');

  const values = tokenValues({ ...input, extension: ext });
  const nodes = parse(template.slice(0, -'.{ext}'.length));
  const tokens = nodes.flatMap((n) => (n.kind === 'optional' ? n.parts : [n]));
  const has = (name: NamingToken) => tokens.some((p) => p.kind === 'token' && p.name === name);

  // When the name already shows the period, its year is not repeated as the tax year.
  if (
    values.Period &&
    (has('Period') || has('PeriodOrDate')) &&
    isPeriod(input.period) &&
    (values.TaxYear === input.period.start.slice(0, 4) ||
      values.TaxYear === input.period.end.slice(0, 4))
  ) {
    values.TaxYear = '';
  }

  const suffix = seriesSuffix(values.DocSlug, input.series);
  const value = (name: NamingToken) =>
    name === 'DocSlug' ? values.DocSlug + suffix : values[name];
  const render = () => {
    const used = new Set<NamingToken>();
    const emit = (part: Part) => {
      if (part.kind === 'text') return part.value;
      used.add(part.name);
      return value(part.name);
    };
    let stem = '';
    for (const node of nodes) {
      if (node.kind === 'optional') {
        const complete = node.parts.every((p) => p.kind === 'text' || value(p.name) !== '');
        if (complete) stem += node.parts.map(emit).join('');
      } else {
        stem += emit(node);
      }
    }
    return { stem: tidy(stem), used };
  };

  // Too long for its folder: shorten whichever name part has the most to spare, a word at
  // a time, until it fits or every part is as short as it may get.
  const limit = (options.maxLength ?? MAX_FILENAME_LENGTH) - ext.length - 1;
  let { stem, used } = render();
  while (stem.length > limit) {
    let pick: NamingToken | null = null;
    let spare = 0;
    for (const name of used) {
      const floor = SHRINK_FLOOR[name];
      if (floor === undefined) continue;
      const room = values[name].length - floor;
      if (room > spare) {
        pick = name;
        spare = room;
      }
    }
    if (!pick) break;
    values[pick] = shorten(values[pick], SHRINK_FLOOR[pick]!);
    ({ stem, used } = render());
  }

  stem = stem.slice(0, MAX_STEM_LENGTH).replace(/[_-]+$/g, '');
  if (!stem) throw new NamingTemplateError('The template produced an empty filename.');
  return `${stem}.${ext}`;
}
