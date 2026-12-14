/**
 * Prints the starter forms' JSON for the database seeds, from STARTER_FORMS in
 * src/lib/forms/schema.ts. Paste each block between its dollar quotes in
 * supabase/migrations/20261214000001_forms.sql and supabase/update-2026-12-14-forms.sql.
 * tests/unit/forms-seed.test.ts fails if they drift. Run: npx tsx scripts/form-seeds.ts
 */
import { STARTER_FORMS } from '../src/lib/forms/schema';

for (const [key, form] of Object.entries(STARTER_FORMS)) {
  const tag = '$' + key + '$';
  console.log(`-- ${key}`);
  console.log(`${tag}${JSON.stringify(form, null, 2)}${tag}::jsonb`);
  console.log();
}
