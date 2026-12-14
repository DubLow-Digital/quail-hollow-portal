import { describe, expect, it } from 'vitest';
import {
  STARTER_FORMS,
  checkValue,
  cleanPrefill,
  displayValue,
  draftSafeValues,
  formatMoney,
  formatSsn,
  idFromLabel,
  initialValues,
  isValidSsn,
  listedRowCounts,
  maskSsn,
  mergeDraft,
  normalizeDate,
  normalizeMoney,
  parseFormSchema,
  prefillTables,
  ssnProblem,
  starterForm,
  tableProgress,
  validateValues,
  type FormSchema,
  type TableField,
} from '@/lib/forms/schema';

// Obviously fake people and numbers only. 123-45-6789 passes the format rules but is a
// well-known example number.
const FAKE_SSN = '123-45-6789';

function form(fields: unknown[]): unknown {
  return { version: 1, fields };
}

function mustParse(raw: unknown): FormSchema {
  const parsed = parseFormSchema(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.schema;
}

const dependents = mustParse(STARTER_FORMS.dependents);
const checks = mustParse(STARTER_FORMS.check_register);
const checksTable = checks.fields.find((f) => f.type === 'table') as TableField;

/** A form with a protected text field, a section with a protected field, and an addable table. */
const mixed = mustParse(
  form([
    { id: 'name', type: 'text', label: 'Your name', required: true },
    { id: 'account', type: 'text', label: 'Bank account number', sensitive: true },
    { id: 'own_ssn', type: 'ssn', label: 'Your SSN' },
    {
      id: 'kids',
      type: 'group',
      label: 'Children',
      repeat: true,
      itemLabel: 'Child',
      min: 0,
      max: 3,
      fields: [
        { id: 'first', type: 'text', label: 'First name' },
        { id: 'ssn', type: 'ssn', label: 'SSN' },
        { id: 'pin', type: 'textarea', label: 'Notes for us', sensitive: true },
      ],
    },
    {
      id: 'expenses',
      type: 'table',
      label: 'Expenses',
      allowAddRows: true,
      columns: [
        { id: 'what', label: 'What', type: 'text', source: 'client', required: true },
        { id: 'cost', label: 'Cost', type: 'currency', source: 'client' },
      ],
    },
  ]),
);

describe('parseFormSchema', () => {
  it('accepts both starter forms unchanged', () => {
    expect(dependents).toEqual(STARTER_FORMS.dependents);
    expect(checks).toEqual(STARTER_FORMS.check_register);
  });

  it('rejects two questions with the same ID', () => {
    const r = parseFormSchema(
      form([
        { id: 'name', type: 'text', label: 'Name' },
        { id: 'name', type: 'text', label: 'Other name' },
      ]),
    );
    expect(r).toEqual({ ok: false, error: 'Two questions share the ID "name".' });
  });

  it('rejects duplicate IDs inside a section and inside a table', () => {
    const group = parseFormSchema(
      form([
        {
          id: 'g',
          type: 'group',
          label: 'Kids',
          fields: [
            { id: 'a', type: 'text', label: 'A' },
            { id: 'a', type: 'text', label: 'B' },
          ],
        },
      ]),
    );
    expect(group.ok).toBe(false);
    const table = parseFormSchema(
      form([
        {
          id: 't',
          type: 'table',
          label: 'Rows',
          allowAddRows: true,
          columns: [
            { id: 'x', label: 'X', type: 'text', source: 'client' },
            { id: 'x', label: 'Y', type: 'text', source: 'client' },
          ],
        },
      ]),
    );
    expect(table.ok).toBe(false);
  });

  it('rejects a dropdown without choices, and repeated choices', () => {
    const none = parseFormSchema(form([{ id: 'pick', type: 'select', label: 'Pick one' }]));
    expect(none).toEqual({ ok: false, error: '"Pick one" is a dropdown with no choices.' });
    const twice = parseFormSchema(
      form([{ id: 'pick', type: 'select', label: 'Pick', options: ['Yes', 'yes'] }]),
    );
    expect(twice.ok).toBe(false);
  });

  it('rejects a table with no column for the client', () => {
    const r = parseFormSchema(
      form([
        {
          id: 't',
          type: 'table',
          label: 'Checks',
          columns: [{ id: 'n', label: 'Check #', type: 'text', source: 'office' }],
        },
      ]),
    );
    expect(r).toEqual({
      ok: false,
      error: '"Checks" needs at least one column the client fills in.',
    });
  });

  it('rejects a table that has no office rows and does not let the client add rows', () => {
    const r = parseFormSchema(
      form([
        {
          id: 't',
          type: 'table',
          label: 'Things',
          columns: [{ id: 'n', label: 'Name', type: 'text', source: 'client' }],
        },
      ]),
    );
    expect(r.ok).toBe(false);
  });

  it('rejects bad IDs, a form of only headings, and min above max', () => {
    expect(parseFormSchema(form([{ id: 'Bad-ID', type: 'text', label: 'X' }])).ok).toBe(false);
    expect(parseFormSchema(form([{ id: 'x', type: 'info', label: 'Hello' }]))).toEqual({
      ok: false,
      error: 'Add at least one question the client answers.',
    });
    expect(
      parseFormSchema(
        form([
          {
            id: 'g',
            type: 'group',
            label: 'Kids',
            repeat: true,
            min: 5,
            max: 2,
            fields: [{ id: 'a', type: 'text', label: 'A' }],
          },
        ]),
      ).ok,
    ).toBe(false);
    expect(parseFormSchema(null).ok).toBe(false);
    expect(parseFormSchema({ version: 2, fields: [] }).ok).toBe(false);
  });

  it('enforces the size limits', () => {
    const many = Array.from({ length: 61 }, (_, i) => ({
      id: `q${i}`,
      type: 'text',
      label: `Q${i}`,
    }));
    expect(parseFormSchema(form(many)).ok).toBe(false);
    const options = Array.from({ length: 51 }, (_, i) => `Choice ${i}`);
    expect(parseFormSchema(form([{ id: 'p', type: 'select', label: 'P', options }])).ok).toBe(
      false,
    );
  });

  it('drops settings that do not apply to a field type', () => {
    const r = mustParse(
      form([
        { id: 'a', type: 'date', label: 'When', sensitive: true, options: ['x'] },
        { id: 'b', type: 'info', label: 'Note', required: true },
      ]),
    );
    expect(r.fields).toEqual([
      { id: 'a', type: 'date', label: 'When' },
      { id: 'b', type: 'info', label: 'Note' },
    ]);
  });
});

describe('idFromLabel', () => {
  it('makes stable, unique IDs', () => {
    expect(idFromLabel('Date of birth', [])).toBe('date_of_birth');
    expect(idFromLabel('Date of birth', ['date_of_birth'])).toBe('date_of_birth_2');
    expect(idFromLabel('Check #', [])).toBe('check');
    expect(idFromLabel('2025 income', [])).toBe('q_2025_income');
    expect(idFromLabel('Résumé', [])).toBe('resume');
    expect(idFromLabel('!!!', [])).toBe('q');
  });
});

describe('draftSafeValues', () => {
  it('never keeps an SSN or a protected field, including inside sections', () => {
    const values = {
      name: 'Pat Example',
      account: '000111222',
      own_ssn: FAKE_SSN,
      kids: [
        { first: 'Sam', ssn: FAKE_SSN, pin: 'secret', extra: 'dropped' },
        { first: 'Alex', ssn: '987-65-4321' },
      ],
      expenses: [{ what: 'Printer paper', cost: '12.50', sneaky: 'x' }],
      unknown_field: 'dropped',
    };
    const safe = draftSafeValues(mixed, values);
    expect(safe).toEqual({
      name: 'Pat Example',
      kids: [{ first: 'Sam' }, { first: 'Alex' }],
      expenses: [{ what: 'Printer paper', cost: '12.50' }],
    });
    const json = JSON.stringify(safe);
    expect(json).not.toContain('6789');
    expect(json).not.toContain('4321');
    expect(json).not.toContain('000111222');
    expect(json).not.toContain('secret');
  });

  it('strips SSNs from the Dependent Card', () => {
    const safe = draftSafeValues(dependents, {
      dependents: [
        {
          first_name: 'Robin',
          last_name: 'Sample',
          date_of_birth: '2015-04-01',
          ssn: FAKE_SSN,
          relationship: 'Daughter',
        },
      ],
      certify: 'yes',
    });
    expect(JSON.stringify(safe)).not.toMatch(/123-?45-?6789/);
    expect(safe.dependents).toEqual([
      {
        first_name: 'Robin',
        last_name: 'Sample',
        date_of_birth: '2015-04-01',
        relationship: 'Daughter',
      },
    ]);
  });

  it('caps items, rows and value length, and ignores junk', () => {
    expect(draftSafeValues(mixed, 'nope')).toEqual({});
    expect(draftSafeValues(mixed, ['nope'])).toEqual({});
    const safe = draftSafeValues(mixed, {
      name: 'x'.repeat(5000),
      kids: Array.from({ length: 10 }, () => ({ first: 'A' })),
      expenses: Array.from({ length: 600 }, () => ({ what: 'w' })),
    });
    expect((safe.name as string).length).toBe(4000);
    expect((safe.kids as unknown[]).length).toBe(3);
    expect((safe.expenses as unknown[]).length).toBe(500);
  });
});

describe('cleanPrefill', () => {
  it('keeps office columns only, normalizes them and drops blank rows', () => {
    const prefill = cleanPrefill(checks, {
      checks: [
        {
          check_number: ' 1001 ',
          date: '1/5/2026',
          amount: '$1,250.5',
          paid_to: 'should be dropped',
        },
        { check_number: '', date: '', amount: '' },
        'junk',
        { check_number: 1002, date: '2026-01-09', amount: '(25.00)' },
      ],
      not_a_table: [{ a: 1 }],
    });
    expect(prefill).toEqual({
      checks: [
        { check_number: '1001', date: '2026-01-05', amount: '1250.50' },
        { check_number: '1002', date: '2026-01-09', amount: '-25.00' },
      ],
    });
  });

  it('returns nothing for junk and for forms without office tables', () => {
    expect(cleanPrefill(checks, null)).toEqual({});
    expect(cleanPrefill(checks, [])).toEqual({});
    expect(cleanPrefill(dependents, { dependents: [{ first_name: 'x' }] })).toEqual({});
    expect(prefillTables(dependents)).toEqual([]);
    expect(prefillTables(checks).map((t) => t.id)).toEqual(['checks']);
  });

  it('caps rows at 500', () => {
    const rows = Array.from({ length: 700 }, (_, i) => ({
      check_number: String(i + 1),
      date: '2026-01-01',
      amount: '1',
    }));
    expect(cleanPrefill(checks, { checks: rows }).checks).toHaveLength(500);
  });
});

describe('initialValues and mergeDraft', () => {
  const prefill = {
    checks: [
      { check_number: '1001', date: '2026-01-05', amount: '10.00' },
      { check_number: '1002', date: '2026-01-06', amount: '20.00' },
    ],
  };

  it('starts with one dependent card, blank answers and the office rows', () => {
    const v = initialValues(dependents);
    expect(v.dependents).toHaveLength(1);
    expect(v.certify).toBe('');
    expect('intro' in v).toBe(false);
    const c = initialValues(checks, prefill);
    expect(c.checks).toEqual([
      { check_number: '1001', date: '2026-01-05', amount: '10.00', paid_to: '', purpose: '' },
      { check_number: '1002', date: '2026-01-06', amount: '20.00', paid_to: '', purpose: '' },
    ]);
    expect(initialValues(mixed).expenses).toEqual([{ what: '', cost: '' }]);
  });

  it('keeps the office values and only lays client columns over listed rows', () => {
    const listed = listedRowCounts(prefill);
    expect(listed).toEqual({ checks: 2 });
    const merged = mergeDraft(
      checks,
      initialValues(checks, prefill),
      {
        checks: [
          { check_number: '9999', amount: '0', paid_to: 'Office Depot', purpose: 'Paper' },
          { paid_to: 'Staples' },
          { check_number: '3', paid_to: 'Added row' },
        ],
      },
      listed,
    );
    expect(merged.checks).toEqual([
      {
        check_number: '1001',
        date: '2026-01-05',
        amount: '10.00',
        paid_to: 'Office Depot',
        purpose: 'Paper',
      },
      {
        check_number: '1002',
        date: '2026-01-06',
        amount: '20.00',
        paid_to: 'Staples',
        purpose: '',
      },
    ]);
  });

  it('brings back added rows when the table allows them, and protected fields stay blank', () => {
    const merged = mergeDraft(mixed, initialValues(mixed), {
      name: 'Pat Example',
      account: '000111222',
      kids: [{ first: 'Sam', ssn: FAKE_SSN }],
      expenses: [{ what: 'Ink', cost: '5.00' }, { what: 'Pens' }],
    });
    expect(merged.name).toBe('Pat Example');
    expect(merged.account).toBe('');
    expect(merged.kids).toEqual([{ first: 'Sam', ssn: '', pin: '' }]);
    expect(merged.expenses).toEqual([
      { what: 'Ink', cost: '5.00' },
      { what: 'Pens', cost: '' },
    ]);
  });
});

describe('validateValues', () => {
  it('skips office columns on listed rows but checks client columns', () => {
    const prefill = { checks: [{ check_number: '1001', date: '', amount: '' }] };
    const listed = listedRowCounts(prefill);
    const values = initialValues(checks, prefill);
    expect(validateValues(checks, values, listed)).toEqual({
      'checks.0.paid_to': 'Required.',
      'checks.0.purpose': 'Required.',
    });
    (values.checks as Record<string, string>[])[0] = {
      ...(values.checks as Record<string, string>[])[0]!,
      paid_to: 'Office Depot',
      purpose: 'Paper',
    };
    expect(validateValues(checks, values, listed)).toEqual({});
  });

  it('refuses rows added to a table that does not allow it', () => {
    const values = {
      checks: [{ check_number: '1', date: '2026-01-01', amount: '1', paid_to: 'A', purpose: 'B' }],
    };
    expect(validateValues(checks, values, {}).checks).toBe('Rows cannot be added here.');
  });

  it('checks every dependent card, including the SSN and the certification', () => {
    const values = {
      dependents: [
        {
          first_name: 'Robin',
          middle_name: '',
          last_name: 'Sample',
          date_of_birth: '2015-02-30',
          ssn: '000-12-3456',
          relationship: 'Cousin',
        },
      ],
      certify: '',
    };
    expect(validateValues(dependents, values)).toEqual({
      'dependents.0.date_of_birth': 'Enter a date, like 01/31/2026.',
      'dependents.0.ssn': 'Check this number.',
      'dependents.0.relationship': 'Choose one of the options.',
      certify: 'Check the box to continue.',
    });
    expect(
      validateValues(dependents, {
        dependents: [
          {
            first_name: 'Robin',
            last_name: 'Sample',
            date_of_birth: '2015-02-28',
            ssn: FAKE_SSN,
            relationship: '',
          },
        ],
        certify: 'yes',
      }),
    ).toEqual({});
    expect(validateValues(dependents, { dependents: [], certify: 'yes' }).dependents).toBe(
      'Add at least 1 dependent.',
    );
  });

  it('checks each answer type', () => {
    expect(checkValue('email', 'pat@example', false)).toBe('Enter an email address.');
    expect(checkValue('email', 'pat@example.com', false)).toBeNull();
    expect(checkValue('phone', '352-555-0100', false)).toBeNull();
    expect(checkValue('phone', '555-0100', false)).toBe('Enter a 10-digit phone number.');
    expect(checkValue('number', '1,234.5', false)).toBeNull();
    expect(checkValue('number', 'twelve', false)).toBe('Enter a number.');
    expect(checkValue('currency', '$12.345', false)).toBe('Enter a dollar amount, like 125.50.');
    expect(checkValue('yes_no', '', true)).toBe('Choose Yes or No.');
    expect(checkValue('text', 'x'.repeat(501), false)).toBe('This is too long.');
    expect(checkValue('textarea', 'x'.repeat(501), false)).toBeNull();
    expect(checkValue('text', '   ', true)).toBe('Required.');
    expect(checkValue('info', '', true)).toBeNull();
  });
});

describe('Social Security numbers', () => {
  it('accepts a well-formed fake number in the usual formats', () => {
    expect(isValidSsn(FAKE_SSN)).toBe(true);
    expect(isValidSsn('123456789')).toBe(true);
    expect(isValidSsn('123 45 6789')).toBe(true);
  });

  it('rejects numbers that are never issued, and wrong lengths', () => {
    for (const bad of ['000-12-3456', '666-12-3456', '912-34-5678', '123-00-4567', '123-45-0000'])
      expect(ssnProblem(bad)).toBe('Check this number.');
    for (const bad of ['12-345-6789', '1234567', '1234567890', 'abc-de-fghi', ''])
      expect(ssnProblem(bad)).toBe('Enter all 9 digits, like 123-45-6789.');
  });

  it('formats and masks', () => {
    expect(formatSsn('1234')).toBe('123-4');
    expect(formatSsn('123456789')).toBe(FAKE_SSN);
    expect(maskSsn(FAKE_SSN)).toBe('***-**-6789');
    expect(maskSsn('123')).toBe('***-**-****');
    expect(displayValue('ssn', FAKE_SSN, { maskSsn: true })).toBe('***-**-6789');
  });
});

describe('dates, amounts and display', () => {
  it('reads common date formats and rejects impossible dates', () => {
    expect(normalizeDate('1/5/2026')).toBe('2026-01-05');
    expect(normalizeDate('01/05/26')).toBe('2026-01-05');
    expect(normalizeDate('2024-02-29')).toBe('2024-02-29');
    expect(normalizeDate('2026-02-29')).toBeNull();
    expect(normalizeDate('13/01/2026')).toBeNull();
    expect(normalizeDate('next tuesday')).toBeNull();
  });

  it('reads dollar amounts', () => {
    expect(normalizeMoney('$1,234.5')).toBe('1234.50');
    expect(normalizeMoney('(25)')).toBe('-25.00');
    expect(normalizeMoney('.5')).toBe('0.50');
    expect(normalizeMoney('12,34')).toBeNull();
    expect(formatMoney('-1234.5')).toBe('-$1,234.50');
  });

  it('shows answers the way the review screen and PDF do', () => {
    expect(displayValue('certify', 'yes')).toBe('[X] Yes');
    expect(displayValue('certify', '')).toBe('[ ] No');
    expect(displayValue('yes_no', 'no')).toBe('No');
    expect(displayValue('date', '2026-01-05')).toBe('01/05/2026');
    expect(displayValue('currency', '1250')).toBe('$1,250.00');
  });

  it('counts finished rows', () => {
    const rows = [
      { check_number: '1', date: '', amount: '', paid_to: 'A', purpose: 'B' },
      { check_number: '2', date: '', amount: '', paid_to: 'A', purpose: '' },
    ];
    expect(tableProgress(checksTable, rows, 2)).toEqual({ done: 1, total: 2 });
  });
});

describe('starterForm', () => {
  it('returns an independent copy', () => {
    const copy = starterForm('dependents');
    copy.fields.pop();
    expect(STARTER_FORMS.dependents.fields).toHaveLength(3);
  });
});
