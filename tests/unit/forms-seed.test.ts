import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STARTER_FORMS, STARTER_FORM_TYPES, type StarterFormKey } from '@/lib/forms/schema';

const root = join(import.meta.dirname, '..', '..');
const migration = readFileSync(
  join(root, 'supabase', 'migrations', '20261214000001_forms.sql'),
  'utf8',
);
const update = readFileSync(join(root, 'supabase', 'update-2026-12-14-forms.sql'), 'utf8');

/** The SQL after the opening comment block. */
function body(sql: string): string {
  return sql.replace(/^(--[^\n]*\n)+\n/, '');
}

function seedJson(key: string): unknown {
  const tag = '$' + key + '$';
  const start = migration.indexOf(tag);
  const end = migration.indexOf(tag + '::jsonb', start + tag.length);
  if (start < 0 || end < 0) throw new Error(`no ${tag} block in the migration`);
  return JSON.parse(migration.slice(start + tag.length, end));
}

describe('forms migration', () => {
  it.each(Object.keys(STARTER_FORMS) as StarterFormKey[])(
    'seeds the %s starter form exactly as STARTER_FORMS defines it (run scripts/form-seeds.ts)',
    (key) => {
      expect(seedJson(key)).toEqual(STARTER_FORMS[key]);
    },
  );

  it.each(Object.values(STARTER_FORM_TYPES))('seeds the $name document type', (t) => {
    expect(migration).toContain(`'${t.name}'`);
    expect(migration).toContain(`'${t.slug}'`);
    expect(migration).toContain(`'${t.subfolder}'`);
  });

  it('the one-time update file runs the same SQL as the migration', () => {
    expect(body(update).startsWith(body(migration).trimEnd())).toBe(true);
  });
});
