import { describe, expect, it } from 'vitest';
import { STARTER_FORMS, parseFormSchema, type TableField } from '@/lib/forms/schema';
import { parseDelimited, rowsForTable } from '@/lib/forms/tabular';

const parsed = parseFormSchema(STARTER_FORMS.check_register);
if (!parsed.ok) throw new Error(parsed.error);
const checks = parsed.schema.fields.find((f) => f.type === 'table') as TableField;

describe('parseDelimited', () => {
  it('reads tab-separated text copied from Excel', () => {
    const text = 'Check #\tDate\tAmount\r\n1001\t1/5/2026\t$1,250.00\r\n1002\t1/9/2026\t25\r\n';
    expect(parseDelimited(text)).toEqual([
      ['Check #', 'Date', 'Amount'],
      ['1001', '1/5/2026', '$1,250.00'],
      ['1002', '1/9/2026', '25'],
    ]);
  });

  it('reads quoted CSV with commas, doubled quotes and line breaks inside quotes', () => {
    const text =
      '\uFEFFnumber,amount,memo\n1001,"1,250.00","Paper, ""bulk"""\n1002,5,"two\nlines"\n\n';
    expect(parseDelimited(text)).toEqual([
      ['number', 'amount', 'memo'],
      ['1001', '1,250.00', 'Paper, "bulk"'],
      ['1002', '5', 'two\nlines'],
    ]);
  });

  it('drops blank lines and handles a missing final newline', () => {
    expect(parseDelimited('a,b\n\n,\nc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseDelimited('')).toEqual([]);
  });
});

describe('rowsForTable', () => {
  it('matches a header by name, in any order and case, and normalizes values', () => {
    const r = rowsForTable(
      'AMOUNT\tcheck number\tdate\tNotes\n$12.50\t1001\t01/05/26\tx\n',
      checks,
    );
    expect(r.header).toBe(true);
    expect(r.ignored).toEqual(['Notes']);
    expect(r.missing).toEqual([]);
    expect(r.rows).toEqual([{ check_number: '1001', date: '2026-01-05', amount: '12.50' }]);
  });

  it('takes columns in order when there is no header', () => {
    const r = rowsForTable('1001,1/5/2026,10\n1002,1/6/2026,"1,020.00"\n', checks);
    expect(r.header).toBe(false);
    expect(r.rows).toEqual([
      { check_number: '1001', date: '2026-01-05', amount: '10.00' },
      { check_number: '1002', date: '2026-01-06', amount: '1020.00' },
    ]);
  });

  it('reports office columns that got no data', () => {
    const r = rowsForTable('Check #,Amount\n1001,5\n', checks);
    expect(r.missing).toEqual(['Date']);
    expect(r.rows).toEqual([{ check_number: '1001', date: '', amount: '5.00' }]);
  });

  it('leaves values it cannot read as typed, for the admin to see in the preview', () => {
    const r = rowsForTable('1001\tsoon\tlots\n', checks);
    expect(r.rows).toEqual([{ check_number: '1001', date: 'soon', amount: 'lots' }]);
  });

  it('returns nothing for empty text', () => {
    expect(rowsForTable('  \n', checks)).toEqual({
      rows: [],
      header: false,
      ignored: [],
      missing: ['Check #', 'Date', 'Amount'],
    });
  });
});
