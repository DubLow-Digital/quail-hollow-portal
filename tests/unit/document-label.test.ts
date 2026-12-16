import { describe, expect, it } from 'vitest';
import { documentLabel, requestTitle } from '@/lib/requests/document-label';

describe('documentLabel', () => {
  it('adds "(front and back)" when the type asks for both sides', () => {
    expect(documentLabel({ name: "Driver's License", requires_front_back: true })).toBe(
      "Driver's License (front and back)",
    );
  });

  it('never mentions front and back when the setting is off', () => {
    expect(documentLabel({ name: "Driver's License", requires_front_back: false })).toBe(
      "Driver's License",
    );
    expect(documentLabel({ name: 'W-2' })).toBe('W-2');
  });

  it('does not repeat it when the name already says so', () => {
    expect(
      documentLabel({ name: 'Insurance card, Front and Back', requires_front_back: true }),
    ).toBe('Insurance card, Front and Back');
  });

  it('falls back when the type is missing', () => {
    expect(documentLabel(null)).toBe('Document');
    expect(documentLabel(undefined, 'a document')).toBe('a document');
  });
});

describe('requestTitle', () => {
  it('names the period of a repeating request instead of the year', () => {
    expect(
      requestTitle(
        { name: 'Payroll Form' },
        { tax_year: 2026, period_start: '2026-12-01', period_end: '2026-12-15' },
      ),
    ).toBe('Payroll Form, Dec 1 – 15, 2026');
    expect(
      requestTitle(
        { name: 'Payroll Form' },
        { period_start: '2026-12-01', period_end: '2026-12-31' },
      ),
    ).toBe('Payroll Form, December 2026');
  });

  it('keeps the tax year for one-off requests', () => {
    expect(requestTitle({ name: 'W-2' }, { tax_year: 2025 })).toBe('W-2 (2025)');
    expect(requestTitle({ name: 'EIN Letter' }, {})).toBe('EIN Letter');
  });
});
