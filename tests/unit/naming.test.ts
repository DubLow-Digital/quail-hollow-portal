import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NAMING_TEMPLATE,
  EARLIER_DEFAULT_NAMING_TEMPLATES,
  MAX_FILENAME_LENGTH,
  MIN_FILENAME_LENGTH,
  NamingTemplateError,
  buildFilename,
  filenameBudget,
  cleanFilenamePart,
  firmDateStamp,
  titleCaseName,
  validateNamingTemplate,
} from '@/lib/naming/filename';
import {
  FolderPathError,
  clientFolderName,
  resolveSubfolder,
  sanitizeFolderSegment,
  validateSubfolderTemplate,
} from '@/lib/naming/folders';

// Noon UTC on Nov 12, 2026 is 7 AM in Ocala.
const NOV_12 = new Date('2026-11-12T12:00:00Z');

const base = {
  firstName: 'Jane',
  lastName: 'Smith',
  docSlug: 'DriversLicense',
  extension: 'pdf',
  date: NOV_12,
};

describe('buildFilename', () => {
  it('matches the brief examples', () => {
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, base)).toBe(
      'JSmith_DriversLicense_2026-11-12.pdf',
    );
    expect(
      buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, docSlug: 'FederalReturn', taxYear: 2025 }),
    ).toBe('JSmith_FederalReturn_2025_2026-11-12.pdf');
  });

  it('produces the acceptance-test name for a photo', () => {
    expect(
      buildFilename(DEFAULT_NAMING_TEMPLATE, {
        ...base,
        firstName: 'Todd',
        lastName: 'Test',
        extension: 'jpg',
      }),
    ).toBe('TTest_DriversLicense_2026-11-12.jpg');
  });

  it('names a repeating request by its period instead of the day it was sent', () => {
    const payroll = { ...base, docSlug: 'PayrollForm' };
    const name = (start: string, end: string) =>
      buildFilename(DEFAULT_NAMING_TEMPLATE, { ...payroll, period: { start, end } });
    expect(name('2026-12-01', '2026-12-15')).toBe('JSmith_PayrollForm_2026-12-01to15.pdf');
    expect(name('2026-12-01', '2026-12-31')).toBe('JSmith_PayrollForm_2026-12.pdf');
    expect(name('2026-11-16', '2026-12-15')).toBe('JSmith_PayrollForm_2026-11-16to12-15.pdf');
    expect(name('2026-12-28', '2027-01-03')).toBe('JSmith_PayrollForm_2026-12-28to2027-01-03.pdf');
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, period: null })).toBe(
      'JSmith_DriversLicense_2026-11-12.pdf',
    );
    // A malformed or backwards period is never written into a filename.
    for (const period of [
      { start: '../x', end: '2026-12-15' },
      { start: '2026-12-15', end: '2026-12-01' },
    ]) {
      expect(buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, period })).toBe(
        'JSmith_DriversLicense_2026-11-12.pdf',
      );
    }
  });

  it('does not repeat the year when the period already shows it', () => {
    const payroll = {
      ...base,
      docSlug: 'PayrollForm',
      period: { start: '2026-12-01', end: '2026-12-15' },
    };
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, { ...payroll, taxYear: 2026 })).toBe(
      'JSmith_PayrollForm_2026-12-01to15.pdf',
    );
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, { ...payroll, taxYear: 2025 })).toBe(
      'JSmith_PayrollForm_2025_2026-12-01to15.pdf',
    );
    // A template without the period keeps the tax year.
    expect(
      buildFilename('{LastName}_{DocSlug}_{TaxYear}.{ext}', { ...payroll, taxYear: 2026 }),
    ).toBe('Smith_PayrollForm_2026.pdf');
  });

  it('still reads the earlier default templates', () => {
    const period = { start: '2026-12-01', end: '2026-12-15' };
    const [first, second] = EARLIER_DEFAULT_NAMING_TEMPLATES;
    expect(buildFilename(first, { ...base, period })).toBe('JSmith_DriversLicense_2026-11-12.pdf');
    expect(buildFilename(second, { ...base, period })).toBe(
      'JSmith_DriversLicense_2026-12-01to15_2026-11-12.pdf',
    );
    expect(EARLIER_DEFAULT_NAMING_TEMPLATES).not.toContain(DEFAULT_NAMING_TEMPLATE);
  });

  it('numbers a document when an account has several repeating ones', () => {
    const period = { start: '2026-12-01', end: '2026-12-31' };
    const name = (docSlug: string, series: number | null) =>
      buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, docSlug, period, series });
    expect(name('PayrollForm', 2)).toBe('JSmith_PayrollForm2_2026-12.pdf');
    expect(name('PayrollForm', 1)).toBe('JSmith_PayrollForm1_2026-12.pdf');
    expect(name('PayrollForm', null)).toBe('JSmith_PayrollForm_2026-12.pdf');
    // A slug that ends in a digit gets a hyphen so W-2 number 2 is not "W22".
    expect(name('W2', 2)).toBe('JSmith_W2-2_2026-12.pdf');
    for (const bad of [0, 100, 1.5, -1])
      expect(name('PayrollForm', bad)).toBe('JSmith_PayrollForm_2026-12.pdf');
  });

  it('shortens long names a word at a time to fit the folder, never the dates', () => {
    const business = {
      firstName: '',
      lastName: 'River Glides Boat Tours and Rentals LLC',
      docSlug: 'PayrollForm',
      period: { start: '2026-12-01', end: '2026-12-15' },
      series: 2,
      extension: 'pdf',
      date: NOV_12,
    };
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, business)).toBe(
      'RiverGlidesBoatToursAndRentalsLlc_PayrollForm2_2026-12-01to15.pdf',
    );
    const short = buildFilename(DEFAULT_NAMING_TEMPLATE, business, { maxLength: 56 });
    expect(short).toBe('RiverGlidesBoatTours_PayrollForm2_2026-12-01to15.pdf');
    expect(short.length).toBeLessThanOrEqual(56);
    // Squeezed hard: every part stops at its shortest, and the dates and number stay.
    const tight = buildFilename(DEFAULT_NAMING_TEMPLATE, business, { maxLength: 20 });
    expect(tight).toBe('RiverGli_PayrollF2_2026-12-01to15.pdf');
    // Hyphenated last names lose their last part first.
    expect(
      buildFilename(
        DEFAULT_NAMING_TEMPLATE,
        { ...base, lastName: 'Featherstonehaugh-Whittingham', docSlug: 'BankStatement' },
        { maxLength: 48 },
      ),
    ).toBe('JFeatherstonehaugh_BankStatement_2026-11-12.pdf');
    // A single long word is cut letter by letter.
    expect(
      buildFilename(
        DEFAULT_NAMING_TEMPLATE,
        { ...base, lastName: 'Featherstonehaugh', docSlug: 'BankStatement' },
        { maxLength: 45 },
      ),
    ).toBe('JFeatherstonehau_BankStatement_2026-11-12.pdf');
  });

  it('never makes a name longer than the limit when it can fit', () => {
    const long = {
      ...base,
      firstName: 'Maximiliana',
      lastName: 'Montgomery-Vanderbilt Featherstone',
      docSlug: 'BusinessFormationDocuments',
      businessName: 'The Very Long Example Holding Company of Central Florida LLC',
      taxYear: 2025,
    };
    for (const maxLength of [56, 64, MAX_FILENAME_LENGTH]) {
      const name = buildFilename(
        '{FirstName}{LastName}_{Business}_{DocSlug}[_{TaxYear}]_{PeriodOrDate}.{ext}',
        long,
        { maxLength },
      );
      expect(name.length).toBeLessThanOrEqual(maxLength);
      expect(name).toMatch(/_2025_2026-11-12\.pdf$/);
    }
    // When even the shortest parts cannot fit, the name keeps its shortest form.
    expect(
      buildFilename(
        '{FirstName}{LastName}_{Business}_{DocSlug}[_{TaxYear}]_{PeriodOrDate}.{ext}',
        long,
        { maxLength: MIN_FILENAME_LENGTH },
      ),
    ).toBe('MaxiMontgome_TheVeryLon_Business_2025_2026-11-12.pdf');
    // The default limit applies when none is given.
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, long).length).toBeLessThanOrEqual(
      MAX_FILENAME_LENGTH,
    );
  });

  it('drops the optional tax year group when there is no year', () => {
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, taxYear: null })).toBe(
      'JSmith_DriversLicense_2026-11-12.pdf',
    );
  });

  it('uses the firm time zone for the date stamp', () => {
    // 02:30 UTC on Nov 13 is still Nov 12 in Florida.
    const lateEvening = new Date('2026-11-13T02:30:00Z');
    expect(buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, date: lateEvening })).toBe(
      'JSmith_DriversLicense_2026-11-12.pdf',
    );
    expect(firmDateStamp(new Date('2026-07-01T03:59:00Z'))).toBe('2026-06-30');
  });

  it('title-cases and cleans names', () => {
    const name = (lastName: string, firstName = 'jane') =>
      buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, firstName, lastName });
    expect(name('smith')).toBe('JSmith_DriversLicense_2026-11-12.pdf');
    expect(name('SMITH')).toBe('JSmith_DriversLicense_2026-11-12.pdf');
    expect(name('McDonald')).toBe('JMcDonald_DriversLicense_2026-11-12.pdf');
    expect(name("o'brien")).toBe('JOBrien_DriversLicense_2026-11-12.pdf');
    expect(name('de la cruz')).toBe('JDeLaCruz_DriversLicense_2026-11-12.pdf');
    expect(name('smith-jones')).toBe('JSmith-Jones_DriversLicense_2026-11-12.pdf');
    expect(name('Peña', 'Ángela')).toBe('APena_DriversLicense_2026-11-12.pdf');
  });

  it('strips characters that could break paths or inject structure', () => {
    const result = buildFilename(DEFAULT_NAMING_TEMPLATE, {
      ...base,
      lastName: '../../etc/passwd',
      firstName: '<script>',
    });
    expect(result).toMatch(/^[A-Za-z0-9_-]+\.pdf$/);
    expect(result).not.toContain('..');
    expect(result).not.toContain('/');
  });

  it('supports custom templates per document type', () => {
    expect(
      buildFilename('{LastName}-{FirstName}_{DocSlug}[_{Business}][_{TaxYear}].{ext}', {
        ...base,
        docSlug: 'BusinessReturn',
        businessName: 'acme widgets, llc',
        taxYear: 2025,
      }),
    ).toBe('Smith-Jane_BusinessReturn_AcmeWidgetsLlc_2025.pdf');
  });

  it('rejects invalid extensions', () => {
    expect(() => buildFilename(DEFAULT_NAMING_TEMPLATE, { ...base, extension: 'p/df' })).toThrow(
      NamingTemplateError,
    );
  });
});

describe('filenameBudget', () => {
  it('leaves room for the folder path, within sensible limits', () => {
    expect(filenameBudget('Smith, Jane/Individual/ID')).toBe(MAX_FILENAME_LENGTH);
    const deep = 'Cornell, Example/Businesses/River Glides Boat Tours and Rentals LLC/Payroll/2026';
    expect(filenameBudget(deep)).toBe(140 - deep.length - 1);
    expect(filenameBudget('x'.repeat(200))).toBe(MIN_FILENAME_LENGTH);
  });
});

describe('validateNamingTemplate', () => {
  it('accepts the default template', () => {
    expect(() => validateNamingTemplate(DEFAULT_NAMING_TEMPLATE)).not.toThrow();
  });

  it.each([
    ['{LastName}_{DocSlug}', 'must end with'],
    ['{LastName}_{Unknown}.{ext}', 'Unknown token'],
    ['{LastName}[_[{TaxYear}]].{ext}', 'nested'],
    ['{LastName}[_{TaxYear}.{ext}', 'Unclosed'],
    ['{LastName}/{DocSlug}.{ext}', 'not allowed'],
    ['{LastName} {DocSlug}.{ext}', 'not allowed'],
    ['{LastName}.x.{ext}', 'Only the final'],
    ['static_name.{ext}', 'at least one token'],
    ['{LastName}[_static].{ext}', 'must contain a token'],
  ])('rejects %s', (template, message) => {
    expect(() => validateNamingTemplate(template)).toThrow(message);
  });
});

describe('name helpers', () => {
  it('cleanFilenamePart keeps only safe characters', () => {
    expect(cleanFilenamePart('W-2 (copy) #1')).toBe('W-2copy1');
  });

  it('titleCaseName handles edge cases', () => {
    expect(titleCaseName('  van der  berg ')).toBe('VanDerBerg');
    expect(titleCaseName('')).toBe('');
  });
});

describe('folders', () => {
  it('names client folders "Last, First"', () => {
    expect(clientFolderName('Jane', 'Smith')).toBe('Smith, Jane');
    expect(clientFolderName(' Jane ', 'Smith/Jones')).toBe('Smith Jones, Jane');
  });

  it('sanitizes SharePoint-invalid characters', () => {
    expect(sanitizeFolderSegment('A:B*C?')).toBe('A B C');
    expect(sanitizeFolderSegment('  Acme, LLC.  ')).toBe('Acme, LLC');
    expect(() => sanitizeFolderSegment('..')).toThrow(FolderPathError);
    expect(() => sanitizeFolderSegment('///')).toThrow(FolderPathError);
    expect(() => sanitizeFolderSegment('CON')).toThrow(FolderPathError);
    expect(() => sanitizeFolderSegment('_vti_bin')).toThrow(FolderPathError);
  });

  it('resolves year and business placeholders', () => {
    expect(resolveSubfolder('Individual/Tax Returns/{year}', { taxYear: 2025 })).toEqual([
      'Individual',
      'Tax Returns',
      '2025',
    ]);
    expect(
      resolveSubfolder('Businesses/{business}/{year}', {
        taxYear: 2024,
        businessName: 'Acme: Widgets',
      }),
    ).toEqual(['Businesses', 'Acme Widgets', '2024']);
    expect(resolveSubfolder('Individual/ID', {})).toEqual(['Individual', 'ID']);
    expect(resolveSubfolder('', {})).toEqual([]);
  });

  it('uses the current year when no tax year is set', () => {
    expect(resolveSubfolder('Income/{year}', { now: NOV_12 })).toEqual(['Income', '2026']);
  });

  it('requires a business name for business folders', () => {
    expect(() => resolveSubfolder('Businesses/{business}', {})).toThrow(FolderPathError);
  });

  it('cannot be tricked into leaving the client folder', () => {
    expect(() => resolveSubfolder('Businesses/{business}', { businessName: '..' })).toThrow(
      FolderPathError,
    );
    expect(
      resolveSubfolder('Businesses/{business}', { businessName: '../../Other, Client' }),
    ).toEqual(['Businesses', 'Other, Client']);
  });

  it('validates admin-entered subfolder templates', () => {
    expect(() => validateSubfolderTemplate('Individual/Tax Returns/{year}')).not.toThrow();
    expect(() => validateSubfolderTemplate('Individual//ID')).toThrow(FolderPathError);
    expect(() => validateSubfolderTemplate('Individual/{client}')).toThrow(FolderPathError);
    expect(() => validateSubfolderTemplate('Individual/ID?')).toThrow(FolderPathError);
  });
});
