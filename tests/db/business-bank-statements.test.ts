import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createTestDatabase } from './harness';

/**
 * Business bank statements: their own type and folder, the business bundle asks for them,
 * and open requests on business accounts move over. Made-up client: Casey Example and
 * Example Bakery LLC.
 */

const root = join(import.meta.dirname, '..', '..');
const MIGRATION = '20261223000001_business_bank_statements.sql';
const UPDATE_SQL = readFileSync(
  join(root, 'supabase', 'update-2026-12-23-business-bank-statements.sql'),
  'utf8',
);

let client: pg.Client;
let drop: () => Promise<void>;
const ids: Record<string, string> = {};

const one = async (sql: string, params: unknown[] = []) =>
  (await client.query(sql, params)).rows[0];

describe.runIf(process.env.TEST_DATABASE_URL)('business bank statements', () => {
  beforeAll(async () => {
    const db = await createTestDatabase({ stopBefore: MIGRATION });
    client = db.client;
    drop = db.drop;
    ids.personal = (
      await one(`select id from document_types where slug_for_filename = 'BankStatement'`)
    ).id;
    ids.casey = (
      await one(
        `insert into clients (first_name, last_name, email, status) values ('Casey', 'Example', 'casey@example.com', 'active') returning id`,
      )
    ).id;
    ids.bakery = (
      await one(
        `insert into clients (first_name, last_name, email, status, kind, business_name, parent_client_id)
         values ('Casey', 'Example', 'casey@example.com', 'active', 'business', 'Example Bakery LLC', $1) returning id`,
        [ids.casey],
      )
    ).id;
    const request = async (clientId: string, status: string) =>
      (
        await one(
          `insert into document_requests (client_id, document_type_id, tax_year, status) values ($1, $2, 2025, $3) returning id`,
          [clientId, ids.personal, status],
        )
      ).id;
    ids.bakeryOpen = await request(ids.bakery!, 'requested');
    ids.bakeryRedo = await request(ids.bakery!, 'redo');
    ids.bakeryUploaded = await request(ids.bakery!, 'uploaded');
    ids.caseyOpen = await request(ids.casey!, 'requested');
    ids.bakerySchedule = (
      await one(
        `insert into request_schedules (client_id, document_type_id, frequency, start_date, day_a, next_period_start)
         values ($1, $2, 'monthly', '2026-12-01', 1, '2026-12-01') returning id`,
        [ids.bakery, ids.personal],
      )
    ).id;
    await db.applyRest();
    ids.business = (
      await one(`select id from document_types where slug_for_filename = 'BusinessBankStatement'`)
    ).id;
  });

  afterAll(async () => {
    await drop?.();
  });

  it('adds Business Bank Statement, filed by business and year', async () => {
    const t = await one(
      `select name, target_subfolder, requires_year from document_types where id = $1`,
      [ids.business],
    );
    expect(t).toEqual({
      name: 'Business Bank Statement',
      target_subfolder: 'Businesses/{business}/Bank Statements/{year}',
      requires_year: true,
    });
  });

  it('renames the personal type and keeps its folder', async () => {
    const t = await one(`select name, target_subfolder from document_types where id = $1`, [
      ids.personal,
    ]);
    expect(t).toEqual({
      name: 'Personal Bank Statement',
      target_subfolder: 'Individual/Income Documents/{year}',
    });
  });

  it('the business bundle asks for business statements, not personal ones', async () => {
    const { rows } = await client.query(
      `select t.slug_for_filename from request_bundle_items i
       join request_bundles b on b.id = i.bundle_id join document_types t on t.id = i.document_type_id
       where b.name = 'New business client'`,
    );
    const slugs = rows.map((r) => r.slug_for_filename);
    expect(slugs).toContain('BusinessBankStatement');
    expect(slugs).not.toContain('BankStatement');
  });

  it('moves open business requests and schedules, and leaves uploaded and personal ones', async () => {
    const typeOf = async (id: string) =>
      (await one(`select document_type_id from document_requests where id = $1`, [id]))
        .document_type_id;
    expect(await typeOf(ids.bakeryOpen!)).toBe(ids.business);
    expect(await typeOf(ids.bakeryRedo!)).toBe(ids.business);
    expect(await typeOf(ids.bakeryUploaded!)).toBe(ids.personal);
    expect(await typeOf(ids.caseyOpen!)).toBe(ids.personal);
    const s = await one(`select document_type_id from request_schedules where id = $1`, [
      ids.bakerySchedule,
    ]);
    expect(s.document_type_id).toBe(ids.business);
  });

  it('the update file can be run again without changing anything', async () => {
    await client.query(UPDATE_SQL);
    await client.query(UPDATE_SQL);
    const { rows } = await client.query(
      `select count(*)::int as n from document_types where slug_for_filename = 'BusinessBankStatement'`,
    );
    expect(rows[0].n).toBe(1);
    const t = await one(`select name from document_types where id = $1`, [ids.personal]);
    expect(t.name).toBe('Personal Bank Statement');
  });
});
