import { z } from 'zod';

/**
 * Fill-in-the-blank forms (a document type with kind = 'form').
 *
 * Pure module shared by the admin form builder, the client form, the PDF builder and the
 * server. The server only ever sees the form's questions (form_schema), the office's rows
 * (form_prefill) and drafts that went through draftSafeValues; the answers a client submits
 * are turned into a PDF in the browser and sent like any other file.
 */

export const FORM_LIMITS = {
  fields: 60,
  subFields: 15,
  columns: 10,
  groupItems: 25,
  tableRows: 500,
  options: 50,
  label: 200,
  help: 1000,
  option: 100,
  itemLabel: 60,
  /** Longest answer kept for any field (a long-answer box). */
  value: 4000,
  /** Longest answer for a one-line field or a table cell. */
  shortValue: 500,
} as const;

export const FIELD_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;

export const FIELD_TYPES = [
  'text',
  'textarea',
  'date',
  'number',
  'currency',
  'email',
  'phone',
  'select',
  'yes_no',
  'ssn',
  'info',
  'certify',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const COLUMN_TYPES = ['text', 'number', 'currency', 'date', 'select'] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const FIELD_TYPE_LABELS: Record<FieldType | 'group' | 'table', string> = {
  text: 'Short answer',
  textarea: 'Long answer',
  date: 'Date',
  number: 'Number',
  currency: 'Dollar amount',
  email: 'Email',
  phone: 'Phone',
  select: 'Dropdown',
  yes_no: 'Yes / No',
  ssn: 'Social Security number',
  info: 'Heading or instructions',
  certify: 'Checkbox to confirm',
  group: 'Section (can repeat)',
  table: 'Table of rows',
};

export const COLUMN_TYPE_LABELS: Record<ColumnType, string> = {
  text: 'Text',
  number: 'Number',
  currency: 'Dollar amount',
  date: 'Date',
  select: 'Dropdown',
};

const id = z
  .string()
  .regex(
    FIELD_ID_RE,
    'IDs use lowercase letters, numbers and underscores, starting with a letter.',
  );
const label = z
  .string()
  .trim()
  .min(1, 'Every question needs a label.')
  .max(FORM_LIMITS.label, `Labels are at most ${FORM_LIMITS.label} characters.`);
const help = z.string().trim().max(FORM_LIMITS.help, 'Help text is too long.').optional();
const options = z
  .array(z.string().trim().min(1, 'A choice is blank.').max(FORM_LIMITS.option))
  .max(FORM_LIMITS.options, `A dropdown has at most ${FORM_LIMITS.options} choices.`);

const simpleFieldSchema = z.object({
  id,
  type: z.enum(FIELD_TYPES),
  label,
  help,
  required: z.boolean().optional(),
  /** "Protected": never saved in a draft (SSN fields are always protected). */
  sensitive: z.boolean().optional(),
  options: options.optional(),
});

const columnSchema = z.object({
  id,
  label,
  type: z.enum(COLUMN_TYPES),
  /** office: Quail Hollow fills it in before sending; client: the client fills it in. */
  source: z.enum(['office', 'client']),
  required: z.boolean().optional(),
  options: options.optional(),
});

const groupFieldSchema = z.object({
  id,
  type: z.literal('group'),
  label,
  help,
  repeat: z.boolean().optional(),
  itemLabel: z.string().trim().max(FORM_LIMITS.itemLabel).optional(),
  min: z.number().int().min(0).max(FORM_LIMITS.groupItems).optional(),
  max: z.number().int().min(1).max(FORM_LIMITS.groupItems).optional(),
  fields: z
    .array(simpleFieldSchema)
    .min(1, 'A section needs at least one question.')
    .max(FORM_LIMITS.subFields, `A section has at most ${FORM_LIMITS.subFields} questions.`),
});

const tableFieldSchema = z.object({
  id,
  type: z.literal('table'),
  label,
  help,
  columns: z
    .array(columnSchema)
    .min(1, 'A table needs at least one column.')
    .max(FORM_LIMITS.columns, `A table has at most ${FORM_LIMITS.columns} columns.`),
  allowAddRows: z.boolean().optional(),
});

const fieldSchema = z.discriminatedUnion('type', [
  groupFieldSchema,
  tableFieldSchema,
  simpleFieldSchema,
]);

export const formSchemaSchema = z
  .object({
    version: z.literal(1),
    fields: z
      .array(fieldSchema)
      .min(1, 'Add at least one question.')
      .max(FORM_LIMITS.fields, `A form has at most ${FORM_LIMITS.fields} questions.`),
  })
  .superRefine((form, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: 'custom', message, path });
    const seen = new Set<string>();
    let answerable = 0;
    form.fields.forEach((f, i) => {
      const name = `"${f.label}"`;
      if (seen.has(f.id)) issue(`Two questions share the ID "${f.id}".`, ['fields', i, 'id']);
      seen.add(f.id);
      if (f.type === 'group') {
        answerable++;
        const subIds = new Set<string>();
        f.fields.forEach((s, j) => {
          if (subIds.has(s.id))
            issue(`Two questions in ${name} share the ID "${s.id}".`, ['fields', i, 'fields', j]);
          subIds.add(s.id);
          checkChoices(s.type, s.options, `${name} → "${s.label}"`, ['fields', i, 'fields', j]);
        });
        if (!f.fields.some((s) => s.type !== 'info'))
          issue(`${name} needs at least one question to answer.`, ['fields', i]);
        const min = f.min ?? 1;
        const max = f.max ?? FORM_LIMITS.groupItems;
        if (f.repeat && min > max)
          issue(`${name}: the minimum is more than the maximum.`, ['fields', i, 'min']);
      } else if (f.type === 'table') {
        answerable++;
        const colIds = new Set<string>();
        f.columns.forEach((c, j) => {
          if (colIds.has(c.id))
            issue(`Two columns in ${name} share the ID "${c.id}".`, ['fields', i, 'columns', j]);
          colIds.add(c.id);
          checkChoices(c.type, c.options, `${name} → "${c.label}"`, ['fields', i, 'columns', j]);
        });
        if (!f.columns.some((c) => c.source === 'client'))
          issue(`${name} needs at least one column the client fills in.`, ['fields', i]);
        if (!f.allowAddRows && !f.columns.some((c) => c.source === 'office'))
          issue(`${name}: let the client add rows, or add a column Quail Hollow fills in.`, [
            'fields',
            i,
          ]);
      } else {
        if (f.type !== 'info') answerable++;
        checkChoices(f.type, f.options, name, ['fields', i]);
      }
    });
    if (answerable === 0) issue('Add at least one question the client answers.', ['fields']);

    function checkChoices(
      type: string,
      choices: string[] | undefined,
      where: string,
      path: (string | number)[],
    ) {
      if (type !== 'select') return;
      if (!choices || choices.length === 0) {
        issue(`${where} is a dropdown with no choices.`, path);
        return;
      }
      if (new Set(choices.map((c) => c.toLowerCase())).size !== choices.length)
        issue(`${where} lists the same choice twice.`, path);
    }
  });

export type FormSchema = z.infer<typeof formSchemaSchema>;
export type FormField = FormSchema['fields'][number];
export type SimpleField = z.infer<typeof simpleFieldSchema>;
export type GroupField = z.infer<typeof groupFieldSchema>;
export type TableField = z.infer<typeof tableFieldSchema>;
export type TableColumn = z.infer<typeof columnSchema>;

export type FormRow = Record<string, string>;
export type FormValue = string | FormRow[];
export type FormValues = Record<string, FormValue>;
/** Rows Quail Hollow filled in before sending, by table ID (office columns only). */
export type FormPrefill = Record<string, FormRow[]>;

export type ParseResult = { ok: true; schema: FormSchema } | { ok: false; error: string };

/** Validates and normalizes a form definition. Messages are written for Aleida. */
export function parseFormSchema(raw: unknown): ParseResult {
  const result = formSchemaSchema.safeParse(raw);
  if (result.success) return { ok: true, schema: tidy(result.data) };
  const first = result.error.issues[0];
  if (!first) return { ok: false, error: 'The form could not be read.' };
  if (first.code === 'custom') return { ok: false, error: first.message };
  return { ok: false, error: `${where(raw, first.path)}${first.message}` };
}

/** "Question 3: " for a built-in check, so Aleida knows where to look. */
function where(raw: unknown, path: PropertyKey[]): string {
  if (path[0] !== 'fields' || typeof path[1] !== 'number') return '';
  const fields = isRecord(raw) && Array.isArray(raw.fields) ? raw.fields : [];
  const f = fields[path[1]];
  const name = isRecord(f) && typeof f.label === 'string' && f.label.trim() ? f.label.trim() : '';
  return `Question ${path[1] + 1}${name ? ` ("${name}")` : ''}: `;
}

/** Drops settings that do not apply to a field's type, so stored forms stay small and clear. */
function tidy(form: FormSchema): FormSchema {
  const simple = (f: SimpleField): SimpleField => {
    const out: SimpleField = { id: f.id, type: f.type, label: f.label };
    if (f.help) out.help = f.help;
    if (f.type !== 'info' && f.required) out.required = true;
    if ((f.type === 'text' || f.type === 'textarea') && f.sensitive) out.sensitive = true;
    if (f.type === 'select') out.options = f.options;
    return out;
  };
  return {
    version: 1,
    fields: form.fields.map((f): FormField => {
      if (f.type === 'group') {
        const g: GroupField = { id: f.id, type: 'group', label: f.label, fields: [] };
        if (f.help) g.help = f.help;
        if (f.repeat) {
          g.repeat = true;
          if (f.itemLabel) g.itemLabel = f.itemLabel;
          if (f.min !== undefined) g.min = f.min;
          if (f.max !== undefined) g.max = f.max;
        }
        g.fields = f.fields.map(simple);
        return g;
      }
      if (f.type === 'table') {
        const t: TableField = { id: f.id, type: 'table', label: f.label, columns: [] };
        if (f.help) t.help = f.help;
        t.columns = f.columns.map((c) => {
          const col: TableColumn = { id: c.id, label: c.label, type: c.type, source: c.source };
          if (c.required) col.required = true;
          if (c.type === 'select') col.options = c.options;
          return col;
        });
        if (f.allowAddRows) t.allowAddRows = true;
        return t;
      }
      return simple(f);
    }),
  };
}

// ---------------------------------------------------------------------------------------
// Field helpers

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** SSNs and fields marked Protected are never saved in a draft or sent to our server. */
export function isProtected(field: { type: string; sensitive?: boolean }): boolean {
  return field.type === 'ssn' || field.sensitive === true;
}

export function officeColumns(table: TableField): TableColumn[] {
  return table.columns.filter((c) => c.source === 'office');
}

export function clientColumns(table: TableField): TableColumn[] {
  return table.columns.filter((c) => c.source === 'client');
}

/** Tables Quail Hollow fills rows into before sending (they have office columns). */
export function prefillTables(schema: FormSchema): TableField[] {
  return schema.fields.filter(
    (f): f is TableField => f.type === 'table' && f.columns.some((c) => c.source === 'office'),
  );
}

export function groupBounds(group: GroupField): { min: number; max: number } {
  if (!group.repeat) return { min: 1, max: 1 };
  const max = group.max ?? FORM_LIMITS.groupItems;
  return { min: Math.min(group.min ?? 1, max), max };
}

/** Makes a stable, unique field ID from a label ("Date of birth" -> "date_of_birth"). */
export function idFromLabel(text: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let base = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
    .replace(/_+$/, '');
  if (!/^[a-z]/.test(base)) base = `q_${base}`.replace(/_+$/, '') || 'q';
  if (base === 'q_') base = 'q';
  let candidate = base;
  for (let n = 2; used.has(candidate); n++) candidate = `${base}_${n}`;
  return candidate;
}

function emptyItem(fields: SimpleField[]): FormRow {
  const item: FormRow = {};
  for (const s of fields) if (s.type !== 'info') item[s.id] = '';
  return item;
}

function emptyRow(table: TableField): FormRow {
  const row: FormRow = {};
  for (const c of table.columns) row[c.id] = '';
  return row;
}

function clip(value: unknown, max: number = FORM_LIMITS.value): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  return value.slice(0, max);
}

// ---------------------------------------------------------------------------------------
// Values

/** The starting answers: blanks, the office's rows in each table, one card per required item. */
export function initialValues(schema: FormSchema, prefill: FormPrefill = {}): FormValues {
  const values: FormValues = {};
  for (const f of schema.fields) {
    if (f.type === 'info') continue;
    if (f.type === 'group') {
      const { min } = groupBounds(f);
      values[f.id] = Array.from({ length: f.repeat ? min : 1 }, () => emptyItem(f.fields));
    } else if (f.type === 'table') {
      const listed = (prefill[f.id] ?? []).map((r) => ({
        ...emptyRow(f),
        ...pick(r, f, 'office'),
      }));
      values[f.id] = listed.length || !f.allowAddRows ? listed : [emptyRow(f)];
    } else {
      values[f.id] = '';
    }
  }
  return values;
}

/** How many rows in each table came from the office (they come first). */
export function listedRowCounts(prefill: FormPrefill | null | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [tableId, rows] of Object.entries(prefill ?? {})) counts[tableId] = rows.length;
  return counts;
}

function pick(row: unknown, table: TableField, source: 'office' | 'client' | 'all'): FormRow {
  const out: FormRow = {};
  if (!isRecord(row)) return out;
  for (const c of table.columns) {
    if (source !== 'all' && c.source !== source) continue;
    const v = clip(row[c.id], FORM_LIMITS.shortValue);
    if (v !== null) out[c.id] = v;
  }
  return out;
}

/**
 * A copy of the answers that is safe to save as a draft: every SSN field and every field
 * marked Protected is dropped (also inside repeating sections), unknown keys are dropped
 * and long values are cut. Used in the browser before saving AND on the server again.
 */
export function draftSafeValues(schema: FormSchema, values: unknown): FormValues {
  const src = isRecord(values) ? values : {};
  const out: FormValues = {};
  for (const f of schema.fields) {
    if (f.type === 'info') continue;
    const v = src[f.id];
    if (f.type === 'group') {
      if (!Array.isArray(v)) continue;
      out[f.id] = v.slice(0, groupBounds(f).max).map((item) => {
        const safe: FormRow = {};
        if (!isRecord(item)) return safe;
        for (const s of f.fields) {
          if (s.type === 'info' || isProtected(s)) continue;
          const sv = clip(item[s.id]);
          if (sv !== null) safe[s.id] = sv;
        }
        return safe;
      });
    } else if (f.type === 'table') {
      if (!Array.isArray(v)) continue;
      out[f.id] = v.slice(0, FORM_LIMITS.tableRows).map((row) => pick(row, f, 'all'));
    } else {
      if (isProtected(f)) continue;
      const sv = clip(v);
      if (sv !== null) out[f.id] = sv;
    }
  }
  return out;
}

/**
 * Puts a saved draft over the starting answers. The office's rows always win for office
 * columns; rows the client added come back only if the table allows adding rows. Protected
 * fields always start blank.
 */
export function mergeDraft(
  schema: FormSchema,
  base: FormValues,
  draft: unknown,
  listed: Record<string, number> = {},
): FormValues {
  const safe = draftSafeValues(schema, draft);
  const out: FormValues = { ...base };
  for (const f of schema.fields) {
    if (f.type === 'info' || !(f.id in safe)) continue;
    const d = safe[f.id];
    if (f.type === 'group') {
      if (!Array.isArray(d)) continue;
      const { min, max } = groupBounds(f);
      const items = d.slice(0, max).map((item) => ({ ...emptyItem(f.fields), ...item }));
      while (items.length < (f.repeat ? min : 1)) items.push(emptyItem(f.fields));
      out[f.id] = f.repeat ? items : items.slice(0, 1);
    } else if (f.type === 'table') {
      if (!Array.isArray(d)) continue;
      const baseRows = Array.isArray(base[f.id]) ? (base[f.id] as FormRow[]) : [];
      const count = listed[f.id] ?? 0;
      const rows: FormRow[] = baseRows
        .slice(0, count)
        .map((row, i) => ({ ...row, ...pick(d[i], f, 'client') }));
      if (f.allowAddRows) {
        const added = d.slice(count).map((row) => ({ ...emptyRow(f), ...pick(row, f, 'all') }));
        rows.push(...added.slice(0, FORM_LIMITS.tableRows - rows.length));
        if (rows.length === 0) rows.push(emptyRow(f));
      }
      out[f.id] = rows;
    } else if (typeof d === 'string') {
      out[f.id] = d;
    }
  }
  return out;
}

/**
 * Keeps only what Quail Hollow may fill in before sending: office columns of tables, as
 * text, with dates and amounts normalized where they can be read. Blank rows are dropped.
 */
export function cleanPrefill(schema: FormSchema, raw: unknown): FormPrefill {
  const out: FormPrefill = {};
  if (!isRecord(raw)) return out;
  for (const t of prefillTables(schema)) {
    const rows = raw[t.id];
    if (!Array.isArray(rows)) continue;
    const cleaned: FormRow[] = [];
    for (const row of rows) {
      if (cleaned.length >= FORM_LIMITS.tableRows) break;
      if (!isRecord(row)) continue;
      const cells: FormRow = {};
      for (const c of officeColumns(t)) {
        const v = (clip(row[c.id], FORM_LIMITS.shortValue) ?? '').trim();
        cells[c.id] = normalizeCell(c.type, v);
      }
      if (Object.values(cells).some((v) => v !== '')) cleaned.push(cells);
    }
    if (cleaned.length) out[t.id] = cleaned;
  }
  return out;
}

/** Normalizes a pasted value for a column: dates to YYYY-MM-DD, amounts to 1234.56. */
export function normalizeCell(type: ColumnType, value: string): string {
  if (!value) return '';
  if (type === 'date') return normalizeDate(value) ?? value;
  if (type === 'currency') return normalizeMoney(value) ?? value;
  if (type === 'number') {
    const n = value.replace(/,/g, '');
    return /^-?\d+(\.\d+)?$/.test(n) ? n : value;
  }
  return value;
}

// ---------------------------------------------------------------------------------------
// Validation

export type FormErrors = Record<string, string>;

/**
 * Checks the answers before submit. Keys: "<field>", "<group>.<n>.<field>" and
 * "<table>.<n>.<column>". Office columns on the rows the office listed are not checked
 * (the client cannot change them).
 */
export function validateValues(
  schema: FormSchema,
  values: FormValues,
  listed: Record<string, number> = {},
): FormErrors {
  const errors: FormErrors = {};
  for (const f of schema.fields) {
    if (f.type === 'info') continue;
    const v = values[f.id];
    if (f.type === 'group') {
      const items = Array.isArray(v) ? v : [];
      const { min, max } = groupBounds(f);
      const noun = (f.itemLabel || 'item').toLowerCase();
      if (items.length < min) errors[f.id] = `Add at least ${min} ${plural(noun, min)}.`;
      if (items.length > max) errors[f.id] = `Add at most ${max} ${plural(noun, max)}.`;
      items.forEach((item, i) => {
        for (const s of f.fields) {
          const problem = checkValue(s.type, item[s.id], !!s.required, s.options);
          if (problem) errors[`${f.id}.${i}.${s.id}`] = problem;
        }
      });
    } else if (f.type === 'table') {
      const rows = Array.isArray(v) ? v : [];
      const count = listed[f.id] ?? 0;
      if (rows.length === 0) errors[f.id] = 'Add at least one row.';
      if (rows.length > FORM_LIMITS.tableRows)
        errors[f.id] = `A table holds at most ${FORM_LIMITS.tableRows} rows.`;
      if (!f.allowAddRows && rows.length > count) errors[f.id] = 'Rows cannot be added here.';
      rows.forEach((row, i) => {
        for (const c of f.columns) {
          if (i < count && c.source === 'office') continue;
          const problem = checkValue(c.type, row[c.id], !!c.required, c.options);
          if (problem) errors[`${f.id}.${i}.${c.id}`] = problem;
        }
      });
    } else {
      const problem = checkValue(f.type, typeof v === 'string' ? v : '', !!f.required, f.options);
      if (problem) errors[f.id] = problem;
    }
  }
  return errors;
}

function plural(noun: string, n: number): string {
  return n === 1 ? noun : noun.endsWith('s') ? noun : `${noun}s`;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** One answer's problem in plain words, or null when it is fine. */
export function checkValue(
  type: FieldType | ColumnType,
  raw: string | undefined,
  required: boolean,
  choices?: string[],
): string | null {
  const v = (raw ?? '').trim();
  if (type === 'info') return null;
  if (type === 'certify') return required && v !== 'yes' ? 'Check the box to continue.' : null;
  if (!v) return required ? (type === 'yes_no' ? 'Choose Yes or No.' : 'Required.') : null;
  const long = type === 'textarea';
  if (v.length > (long ? FORM_LIMITS.value : FORM_LIMITS.shortValue)) return 'This is too long.';
  switch (type) {
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && normalizeDate(v) === v
        ? null
        : 'Enter a date, like 01/31/2026.';
    case 'number':
      return /^-?\d+(\.\d+)?$/.test(v.replace(/,/g, '')) ? null : 'Enter a number.';
    case 'currency':
      return normalizeMoney(v) !== null ? null : 'Enter a dollar amount, like 125.50.';
    case 'email':
      return EMAIL_RE.test(v) ? null : 'Enter an email address.';
    case 'phone': {
      const d = v.replace(/\D/g, '');
      return d.length === 10 || (d.length === 11 && d.startsWith('1'))
        ? null
        : 'Enter a 10-digit phone number.';
    }
    case 'select':
      return choices?.includes(v) ? null : 'Choose one of the options.';
    case 'yes_no':
      return v === 'yes' || v === 'no' ? null : 'Choose Yes or No.';
    case 'ssn':
      return ssnProblem(v);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------
// Social Security numbers (validated and masked in the browser only)

export function ssnDigits(value: string): string {
  return value.replace(/\D/g, '').slice(0, 9);
}

/** "123456789" -> "123-45-6789" (partial input is formatted as far as it goes). */
export function formatSsn(value: string): string {
  const d = ssnDigits(value);
  if (d.length <= 3) return d;
  if (d.length <= 5) return `${d.slice(0, 3)}-${d.slice(3)}`;
  return `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`;
}

/** "***-**-6789". */
export function maskSsn(value: string): string {
  const d = ssnDigits(value);
  return d.length === 9 ? `***-**-${d.slice(5)}` : '***-**-****';
}

/** Why an SSN cannot be right, or null. Area 000, 666 and 900-999, group 00 and serial 0000 are never issued. */
export function ssnProblem(value: string): string | null {
  const raw = value.trim();
  if (!/^\d{3}-?\d{2}-?\d{4}$/.test(raw) && !/^\d{3} \d{2} \d{4}$/.test(raw))
    return 'Enter all 9 digits, like 123-45-6789.';
  const d = ssnDigits(raw);
  const area = d.slice(0, 3);
  if (area === '000' || area === '666' || area[0] === '9') return 'Check this number.';
  if (d.slice(3, 5) === '00' || d.slice(5) === '0000') return 'Check this number.';
  return null;
}

export function isValidSsn(value: string): boolean {
  return ssnProblem(value) === null;
}

// ---------------------------------------------------------------------------------------
// Dates and amounts

/** Reads 2026-01-31, 1/31/2026, 01/31/26 or 1-31-2026 and returns YYYY-MM-DD, or null. */
export function normalizeDate(value: string): string | null {
  const v = value.trim();
  let y: number, m: number, d: number;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(v))) {
    [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (match[3]!.length === 2) y += y >= 70 ? 1900 : 2000;
  } else {
    return null;
  }
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d > days) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "2026-01-31" -> "01/31/2026" (other text is returned as it is). */
export function formatDateUs(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  return match ? `${match[2]}/${match[3]}/${match[1]}` : value;
}

/** Reads "$1,234.5", "1234.50" or "(25.00)" and returns "1234.50" / "-25.00", or null. */
export function normalizeMoney(value: string): string | null {
  let v = value.trim().replace(/\s/g, '');
  let negative = false;
  if (/^\(.*\)$/.test(v)) {
    negative = true;
    v = v.slice(1, -1);
  }
  if (v.startsWith('-')) {
    negative = !negative;
    v = v.slice(1);
  }
  v = v.replace(/^\$/, '');
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$|^\.\d{1,2}$/.test(v)) return null;
  const n = Number(v.replace(/,/g, ''));
  if (!Number.isFinite(n) || n > 1e12) return null;
  return `${negative && n !== 0 ? '-' : ''}${n.toFixed(2)}`;
}

/** "1234.5" -> "$1,234.50" (other text is returned as it is). */
export function formatMoney(value: string): string {
  const n = normalizeMoney(value);
  if (n === null) return value;
  const num = Number(n);
  const text = Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${num < 0 ? '-' : ''}$${text}`;
}

/** An answer as it reads on the review screen and in the PDF. */
export function displayValue(
  type: FieldType | ColumnType,
  value: string | undefined,
  opts: { maskSsn?: boolean } = {},
): string {
  const v = (value ?? '').trim();
  if (type === 'certify') return v === 'yes' ? '[X] Yes' : '[ ] No';
  if (!v) return '';
  switch (type) {
    case 'yes_no':
      return v === 'yes' ? 'Yes' : v === 'no' ? 'No' : v;
    case 'date':
      return formatDateUs(v);
    case 'currency':
      return formatMoney(v);
    case 'ssn':
      return opts.maskSsn ? maskSsn(v) : formatSsn(v);
    default:
      return v;
  }
}

/** Rows finished in a table: every required column the client fills in has an answer. */
export function tableProgress(
  table: TableField,
  rows: FormRow[],
  listed = 0,
): { done: number; total: number } {
  let done = 0;
  rows.forEach((row, i) => {
    const cols = table.columns.filter((c) => i >= listed || c.source === 'client');
    const required = cols.filter((c) => c.required);
    const filled = (c: TableColumn) => (row[c.id] ?? '').trim() !== '';
    if (required.length ? required.every(filled) : cols.some(filled)) done++;
  });
  return { done, total: rows.length };
}

// ---------------------------------------------------------------------------------------
// Starter forms. The database seeds are generated from these (scripts/form-seeds.ts) and a
// unit test checks the migration still matches, so the two never drift.

export const STARTER_FORMS = {
  dependents: {
    version: 1,
    fields: [
      {
        id: 'intro',
        type: 'info',
        label: 'Your dependents',
        help: 'Add one card for each dependent. Use each legal name exactly as it appears on their Social Security card.',
      },
      {
        id: 'dependents',
        type: 'group',
        label: 'Dependents',
        repeat: true,
        itemLabel: 'Dependent',
        min: 1,
        max: 15,
        fields: [
          { id: 'first_name', type: 'text', label: 'Legal first name', required: true },
          { id: 'middle_name', type: 'text', label: 'Legal middle name' },
          { id: 'last_name', type: 'text', label: 'Legal last name', required: true },
          { id: 'date_of_birth', type: 'date', label: 'Date of birth', required: true },
          { id: 'ssn', type: 'ssn', label: 'Social Security number', required: true },
          {
            id: 'relationship',
            type: 'select',
            label: 'Relationship to you',
            options: [
              'Son',
              'Daughter',
              'Stepchild',
              'Foster child',
              'Grandchild',
              'Brother or sister',
              'Niece or nephew',
              'Parent',
              'Other relative',
              'Other',
            ],
          },
        ],
      },
      {
        id: 'certify',
        type: 'certify',
        label: 'The information above is true and complete to the best of my knowledge.',
        required: true,
      },
    ],
  },
  check_register: {
    version: 1,
    fields: [
      {
        id: 'intro',
        type: 'info',
        label: 'Tell us about these checks',
        help: 'For each check, enter who it was paid to and what it was for.',
      },
      {
        id: 'checks',
        type: 'table',
        label: 'Checks',
        columns: [
          { id: 'check_number', label: 'Check #', type: 'text', source: 'office', required: true },
          { id: 'date', label: 'Date', type: 'date', source: 'office', required: true },
          { id: 'amount', label: 'Amount', type: 'currency', source: 'office', required: true },
          { id: 'paid_to', label: 'Paid to', type: 'text', source: 'client', required: true },
          {
            id: 'purpose',
            label: 'What it was for',
            type: 'text',
            source: 'client',
            required: true,
          },
        ],
      },
    ],
  },
} satisfies Record<string, FormSchema>;

export type StarterFormKey = keyof typeof STARTER_FORMS;

/** The document types the starter forms are seeded as. */
export const STARTER_FORM_TYPES: Record<
  StarterFormKey,
  {
    name: string;
    description: string;
    slug: string;
    subfolder: string;
    requiresYear: boolean;
    sortOrder: number;
  }
> = {
  dependents: {
    name: 'Dependent Card',
    description:
      'Legal name, date of birth and Social Security number for each dependent you claim.',
    slug: 'Dependents',
    subfolder: 'Dependents',
    requiresYear: true,
    sortOrder: 200,
  },
  check_register: {
    name: 'Check Register',
    description: 'Tell us who each check was paid to and what it was for.',
    slug: 'CheckRegister',
    subfolder: 'Bookkeeping',
    requiresYear: false,
    sortOrder: 210,
  },
};

/** A fresh, editable copy of a starter form. */
export function starterForm(key: StarterFormKey): FormSchema {
  return JSON.parse(JSON.stringify(STARTER_FORMS[key])) as FormSchema;
}
