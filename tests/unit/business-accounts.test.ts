import { describe, expect, it } from 'vitest';
import {
  accountKindLabel,
  accountName,
  namingNames,
  outstandingCounts,
  pickActiveAccount,
  sortAccounts,
} from '@/lib/clients/accounts';
import { accountSubfolderTemplate, resolveSubfolder } from '@/lib/naming/folders';
import { DEFAULT_NAMING_TEMPLATE, buildFilename } from '@/lib/naming/filename';
import { personFromRows } from '@/lib/clients/users';
import { classifyPath } from '@/lib/auth/routes';

// A fake family: Casey Example, their household and two businesses.
const household = {
  id: 'a-household',
  kind: 'individual' as const,
  first_name: 'Casey',
  last_name: 'Example',
  business_name: null,
};
const sandbar = {
  id: 'b-sandbar',
  kind: 'business' as const,
  first_name: 'Casey',
  last_name: 'Example',
  business_name: 'Sandbar Outfitters LLC',
};
const heron = {
  id: 'c-heron',
  kind: 'business' as const,
  first_name: 'Casey',
  last_name: 'Example',
  business_name: '  Blue Heron Rentals LLC ',
};

const NOV_12 = new Date('2026-11-12T12:00:00Z');

describe('account names', () => {
  it('names a business by its business name and a person by their name', () => {
    expect(accountName(household)).toBe('Casey Example');
    expect(accountName(sandbar)).toBe('Sandbar Outfitters LLC');
    expect(accountName(heron)).toBe('Blue Heron Rentals LLC');
    expect(accountKindLabel('business')).toBe('Business');
    expect(accountKindLabel('individual')).toBe('Individual');
  });

  it('falls back to the person name for a business with no name', () => {
    expect(accountName({ ...sandbar, business_name: ' ' })).toBe('Casey Example');
  });

  it('lists the household first, then businesses alphabetically', () => {
    expect(sortAccounts([sandbar, heron, household]).map((a) => a.id)).toEqual([
      'a-household',
      'c-heron',
      'b-sandbar',
    ]);
  });
});

describe('choosing the account to show', () => {
  const accounts = sortAccounts([household, sandbar, heron]);

  it('shows the account asked for when the person may see it', () => {
    expect(pickActiveAccount(accounts, 'b-sandbar')?.id).toBe('b-sandbar');
  });

  it('ignores an account the person may not see', () => {
    expect(pickActiveAccount(accounts, 'z-someone-else')?.id).toBe('a-household');
    expect(pickActiveAccount([sandbar], 'a-household')?.id).toBe('b-sandbar');
  });

  it('starts on the first account with something still needed', () => {
    const counts = outstandingCounts([
      { client_id: 'b-sandbar', status: 'requested' },
      { client_id: 'b-sandbar', status: 'redo' },
      { client_id: 'a-household', status: 'accepted' },
      { client_id: 'c-heron', status: 'uploaded' },
    ]);
    expect(counts).toEqual({ 'b-sandbar': 2 });
    expect(pickActiveAccount(accounts, null, counts)?.id).toBe('b-sandbar');
    expect(pickActiveAccount(accounts, undefined, {})?.id).toBe('a-household');
    expect(pickActiveAccount([], null)).toBeNull();
  });
});

describe('business files', () => {
  it('names a business file after the business', () => {
    expect(
      buildFilename(DEFAULT_NAMING_TEMPLATE, {
        ...namingNames(sandbar),
        docSlug: 'EINLetter',
        extension: 'pdf',
        date: NOV_12,
      }),
    ).toBe('SandbarOutfittersLlc_EINLetter_2026-11-12.pdf');
    expect(
      buildFilename(DEFAULT_NAMING_TEMPLATE, {
        ...namingNames(household),
        docSlug: 'DriversLicense',
        extension: 'jpg',
        date: NOV_12,
      }),
    ).toBe('CExample_DriversLicense_2026-11-12.jpg');
  });

  it('files into the business folder itself, not a Businesses folder inside it', () => {
    expect(accountSubfolderTemplate('Businesses/{business}/{year}', 'business')).toBe('{year}');
    expect(accountSubfolderTemplate('Businesses', 'business')).toBe('');
    expect(accountSubfolderTemplate('Individual/ID', 'business')).toBe('ID');
    expect(accountSubfolderTemplate('Tax Returns/{year}', 'business')).toBe('Tax Returns/{year}');
    expect(accountSubfolderTemplate('Individual/ID', 'individual')).toBe('Individual/ID');
    expect(accountSubfolderTemplate('Businesses/{business}/{year}', undefined)).toBe(
      'Businesses/{business}/{year}',
    );
  });

  it('resolves business subfolders without asking for a business name twice', () => {
    expect(
      resolveSubfolder('Businesses/{business}/{year}', {
        taxYear: 2025,
        accountKind: 'business',
        businessName: 'Sandbar Outfitters LLC',
      }),
    ).toEqual(['2025']);
    expect(resolveSubfolder('Individual/ID', { accountKind: 'business' })).toEqual(['ID']);
    expect(
      resolveSubfolder('Businesses/{business}/{year}', {
        taxYear: 2025,
        accountKind: 'individual',
        businessName: 'Sandbar Outfitters LLC',
      }),
    ).toEqual(['Businesses', 'Sandbar Outfitters LLC', '2025']);
  });

  it('files business bank statements in the business folder by year, never Individual', () => {
    const template = 'Businesses/{business}/Bank Statements/{year}';
    expect(
      resolveSubfolder(template, {
        taxYear: 2025,
        accountKind: 'business',
        businessName: 'Sandbar Outfitters LLC',
      }),
    ).toEqual(['Bank Statements', '2025']);
    expect(
      resolveSubfolder(template, {
        taxYear: 2025,
        accountKind: 'individual',
        businessName: 'Sandbar Outfitters LLC',
      }),
    ).toEqual(['Businesses', 'Sandbar Outfitters LLC', 'Bank Statements', '2025']);
  });
});

describe('one sign-in across accounts', () => {
  const row = (over: Partial<Parameters<typeof personFromRows>[0][number]>) => ({
    id: 'row-1',
    client_id: 'a-household',
    email: 'casey@example.test',
    first_name: 'Casey',
    last_name: 'Example',
    role: 'primary' as const,
    status: 'invited' as const,
    auth_user_id: 'auth-1',
    password_set_at: null,
    created_at: '2026-12-01T10:00:00Z',
    clients: { status: 'active' },
    ...over,
  });

  it('folds a person’s rows into one sign-in with every account', () => {
    const person = personFromRows([
      row({
        id: 'row-2',
        client_id: 'b-sandbar',
        role: 'member',
        status: 'active',
        created_at: '2026-12-05T10:00:00Z',
        password_set_at: '2026-12-06T10:00:00Z',
      }),
      row({ password_set_at: '2026-12-02T10:00:00Z' }),
    ]);
    expect(person).toMatchObject({
      id: 'row-1',
      client_id: 'a-household',
      auth_user_id: 'auth-1',
      status: 'active',
      password_set_at: '2026-12-06T10:00:00Z',
    });
    expect(person?.access).toEqual([
      { id: 'row-1', client_id: 'a-household', role: 'primary' },
      { id: 'row-2', client_id: 'b-sandbar', role: 'member' },
    ]);
  });

  it('leaves out removed rows and archived accounts', () => {
    const person = personFromRows([
      row({}),
      row({ id: 'row-2', client_id: 'b-sandbar', status: 'removed' }),
      row({ id: 'row-3', client_id: 'c-heron', clients: [{ status: 'archived' }] }),
    ]);
    expect(person?.access.map((a) => a.client_id)).toEqual(['a-household']);
    expect(personFromRows([row({ clients: { status: 'archived' } })])).toBeNull();
    expect(personFromRows([row({ auth_user_id: null })])).toBeNull();
    expect(personFromRows([])).toBeNull();
  });

  it('refuses rows that disagree about the sign-in', () => {
    expect(
      personFromRows([row({}), row({ id: 'row-2', client_id: 'b-sandbar', auth_user_id: 'x' })]),
    ).toBeNull();
  });
});

describe('view as', () => {
  it('is part of the admin area', () => {
    expect(classifyPath('/admin/view-as/00000000-0000-4000-8000-000000000000')).toBe('admin');
    expect(
      classifyPath(
        '/admin/view-as/00000000-0000-4000-8000-000000000000/request/00000000-0000-4000-8000-000000000001',
      ),
    ).toBe('admin');
  });
});
