import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { asRole, createTestDatabase, errorCode } from './harness';

/**
 * Businesses as their own accounts, and people who can see several accounts.
 *
 * A made-up family: Casey Example owns the household return and two businesses. Casey's
 * spouse Jordan sees the household and one business. Casey's business partner Riley sees
 * only the business they share. Pat Other is a different client entirely.
 */

const root = join(import.meta.dirname, '..', '..');
const MIGRATION = '20261215000001_business_accounts.sql';
const UPDATE_SQL = readFileSync(
  join(root, 'supabase', 'update-2026-12-15-business-accounts.sql'),
  'utf8',
);

const CASEY = '00000000-0000-4000-8000-00000000ca5e';
const JORDAN = '00000000-0000-4000-8000-0000000004d0';
const RILEY = '00000000-0000-4000-8000-00000000011e';
const PAT = '00000000-0000-4000-8000-00000000005a';
const SPARE = '00000000-0000-4000-8000-0000000005fa';

let client: pg.Client;
let drop: () => Promise<void>;
const ids: Record<string, string> = {};

async function insertClient(values: {
  first: string;
  last: string;
  email: string;
  kind?: 'individual' | 'business';
  business?: string | null;
  parent?: string | null;
}): Promise<string> {
  const { rows } = await client.query(
    `insert into clients (first_name, last_name, email, status, kind, business_name, parent_client_id,
                          sharepoint_folder_id)
     values ($1, $2, $3, 'active', $4, $5, $6, gen_random_uuid()::text) returning id`,
    [
      values.first,
      values.last,
      values.email,
      values.kind ?? 'individual',
      values.business ?? null,
      values.parent ?? null,
    ],
  );
  return rows[0].id;
}

async function addAccess(
  clientId: string | undefined,
  email: string,
  first: string,
  authUserId: string,
  role: 'primary' | 'member' = 'member',
): Promise<string> {
  const { rows } = await client.query(
    `insert into client_users (client_id, email, first_name, last_name, role, status, auth_user_id)
     values ($1, $2, $3, 'Example', $4, 'active', $5) returning id`,
    [clientId, email, first, role, authUserId],
  );
  return rows[0].id;
}

beforeAll(async () => {
  ({ client, drop } = await createTestDatabase());
  await client.query(
    `insert into auth.users (id, email) values
       ($1, 'casey.example@example.test'), ($2, 'jordan.example@example.test'),
       ($3, 'riley.partner@example.test'), ($4, 'pat.other@example.test'),
       ($5, 'spare@example.test')`,
    [CASEY, JORDAN, RILEY, PAT, SPARE],
  );

  ids.household = await insertClient({
    first: 'Casey',
    last: 'Example',
    email: 'casey.example@example.test',
  });
  ids.sandbar = await insertClient({
    first: 'Casey',
    last: 'Example',
    email: 'casey.example@example.test',
    kind: 'business',
    business: 'Sandbar Outfitters LLC',
    parent: ids.household,
  });
  ids.heron = await insertClient({
    first: 'Casey',
    last: 'Example',
    email: 'casey.example@example.test',
    kind: 'business',
    business: 'Blue Heron Rentals LLC',
    parent: ids.household,
  });
  ids.other = await insertClient({ first: 'Pat', last: 'Other', email: 'pat.other@example.test' });

  for (const account of ['household', 'sandbar', 'heron']) {
    ids[`casey_${account}`] = await addAccess(
      ids[account]!,
      'casey.example@example.test',
      'Casey',
      CASEY,
      'primary',
    );
  }
  ids.jordan_household = await addAccess(
    ids.household,
    'jordan.example@example.test',
    'Jordan',
    JORDAN,
  );
  ids.jordan_sandbar = await addAccess(
    ids.sandbar,
    'jordan.example@example.test',
    'Jordan',
    JORDAN,
  );
  ids.riley_heron = await addAccess(ids.heron, 'riley.partner@example.test', 'Riley', RILEY);
  await addAccess(ids.other, 'pat.other@example.test', 'Pat', PAT, 'primary');

  const types = await client.query(`select id, slug_for_filename from document_types`);
  for (const row of types.rows) ids[`type_${row.slug_for_filename}`] = row.id;

  const reqs = await client.query(
    `insert into document_requests (client_id, document_type_id, business_name, status)
     values ($1, $5, null, 'requested'),
            ($2, $6, 'Sandbar Outfitters LLC', 'requested'),
            ($3, $7, 'Blue Heron Rentals LLC', 'uploaded'),
            ($4, $5, null, 'requested')
     returning id, client_id`,
    [
      ids.household,
      ids.sandbar,
      ids.heron,
      ids.other,
      ids.type_DriversLicense,
      ids.type_W9,
      ids.type_EINLetter,
    ],
  );
  ids.req_household = reqs.rows[0].id;
  ids.req_sandbar = reqs.rows[1].id;
  ids.req_heron = reqs.rows[2].id;
  ids.req_other = reqs.rows[3].id;

  await client.query(
    `insert into uploads (request_id, client_id, final_filename, target_folder_id, target_folder_path,
                          declared_size_bytes, size_bytes, mime, status, uploaded_by)
     values ($1, $2, 'BlueHeronRentalsLLC_EINLetter_2026-12-15.pdf', 'F-HERON',
             'Example, Casey/Businesses/Blue Heron Rentals LLC', 1000, 1000, 'application/pdf',
             'complete', $3)`,
    [ids.req_heron, ids.heron, ids.riley_heron],
  );
}, 60_000);

afterAll(async () => {
  await drop?.();
});

async function visible(sub: string, opts: { fullSignIn?: boolean } = {}) {
  return asRole(
    client,
    'authenticated',
    sub,
    async (q) => ({
      clients: new Set((await q('select id from clients')).rows.map((r) => r.id as string)),
      requests: new Set(
        (await q('select id from document_requests')).rows.map((r) => r.id as string),
      ),
      uploads: (await q('select id, client_id from uploads')).rows.map(
        (r) => r.client_id as string,
      ),
      people: (await q('select client_id, email from client_users')).rows.map(
        (r) => `${r.email}@${r.client_id}`,
      ),
      types: new Set((await q('select id from document_types')).rows.map((r) => r.id as string)),
    }),
    opts,
  );
}

describe('who sees which account', () => {
  it('the owner sees the household and both businesses, and nothing else', async () => {
    const v = await visible(CASEY);
    expect(v.clients).toEqual(new Set([ids.household, ids.sandbar, ids.heron]));
    expect(v.requests).toEqual(new Set([ids.req_household, ids.req_sandbar, ids.req_heron]));
    expect(v.uploads).toEqual([ids.heron]);
  });

  it('the spouse sees the two accounts they were given', async () => {
    const v = await visible(JORDAN);
    expect(v.clients).toEqual(new Set([ids.household, ids.sandbar]));
    expect(v.requests).toEqual(new Set([ids.req_household, ids.req_sandbar]));
    expect(v.uploads).toEqual([]);
  });

  it('the business partner sees only the shared business', async () => {
    const v = await visible(RILEY);
    expect(v.clients).toEqual(new Set([ids.heron]));
    expect(v.requests).toEqual(new Set([ids.req_heron]));
    expect(v.uploads).toEqual([ids.heron]);
  });

  it('the partner cannot look up the household or the other business by id', async () => {
    const rows = await asRole(client, 'authenticated', RILEY, async (q) => [
      ...(await q('select id from clients where id = any($1)', [[ids.household, ids.sandbar]]))
        .rows,
      ...(
        await q('select id from document_requests where id = any($1)', [
          [ids.req_household, ids.req_sandbar, ids.req_other],
        ])
      ).rows,
    ]);
    expect(rows).toEqual([]);
  });

  it('people lists follow the accounts: the partner never sees the spouse', async () => {
    const riley = await visible(RILEY);
    expect(new Set(riley.people)).toEqual(
      new Set([
        `casey.example@example.test@${ids.heron}`,
        `riley.partner@example.test@${ids.heron}`,
      ]),
    );
    const jordan = await visible(JORDAN);
    expect(jordan.people.some((p) => p.startsWith('riley.partner@'))).toBe(false);
    expect(jordan.people.some((p) => p.endsWith(ids.heron!))).toBe(false);
  });

  it('document types show only when requested on an account the person can see', async () => {
    expect((await visible(RILEY)).types).toEqual(new Set([ids.type_EINLetter]));
    expect((await visible(JORDAN)).types).toEqual(new Set([ids.type_DriversLicense, ids.type_W9]));
  });

  it('a different client sees none of the family', async () => {
    const v = await visible(PAT);
    expect(v.clients).toEqual(new Set([ids.other]));
    expect(v.requests).toEqual(new Set([ids.req_other]));
    expect(v.people).toEqual([`pat.other@example.test@${ids.other}`]);
  });

  it('a session that was not approved after a full sign-in sees nothing', async () => {
    const v = await visible(CASEY, { fullSignIn: false });
    expect(v.clients.size + v.requests.size + v.uploads.length + v.people.length).toBe(0);
  });

  it('an archived business disappears for everyone, the rest stays', async () => {
    await client.query(`update clients set status = 'archived' where id = $1`, [ids.sandbar]);
    try {
      expect((await visible(JORDAN)).clients).toEqual(new Set([ids.household]));
      expect((await visible(CASEY)).clients).toEqual(new Set([ids.household, ids.heron]));
    } finally {
      await client.query(`update clients set status = 'active' where id = $1`, [ids.sandbar]);
    }
  });

  it('removing one access leaves the others', async () => {
    await client.query(`update client_users set status = 'removed' where id = $1`, [
      ids.jordan_sandbar,
    ]);
    try {
      expect((await visible(JORDAN)).clients).toEqual(new Set([ids.household]));
    } finally {
      await client.query(`update client_users set status = 'active' where id = $1`, [
        ids.jordan_sandbar,
      ]);
    }
  });

  it('clients can read an account kind and business name, but not the parent link', async () => {
    const rows = await asRole(client, 'authenticated', CASEY, (q) =>
      q('select id, kind, business_name from clients order by kind, business_name'),
    );
    expect(rows.rows.map((r) => [r.kind, r.business_name])).toEqual([
      ['business', 'Blue Heron Rentals LLC'],
      ['business', 'Sandbar Outfitters LLC'],
      ['individual', null],
    ]);
    const code = await asRole(client, 'authenticated', CASEY, (q) =>
      errorCode(q, 'select parent_client_id from clients'),
    );
    expect(code).toBe('42501');
  });

  it('clients still cannot write accounts or access rows', async () => {
    const codes = await asRole(client, 'authenticated', CASEY, async (q) => [
      await errorCode(
        q,
        `insert into client_users (client_id, email, auth_user_id) values ($1, 'x@example.test', $2)`,
        [ids.other, CASEY],
      ),
      await errorCode(q, `update clients set business_name = 'Changed' where id = $1`, [ids.heron]),
    ]);
    expect(codes).toEqual(['42501', '42501']);
  });
});

describe('account rules', () => {
  it('one individual client per email, while businesses may share it', async () => {
    let code: string | null = null;
    try {
      await insertClient({ first: 'Casey', last: 'Again', email: 'casey.example@example.test' });
    } catch (err) {
      code = (err as { code?: string }).code ?? null;
    }
    expect(code).toBe('23505');
    // A third business with the same contact email is fine.
    const id = await insertClient({
      first: 'Casey',
      last: 'Example',
      email: 'casey.example@example.test',
      kind: 'business',
      business: 'Third Coast Bait Co',
      parent: ids.household,
    });
    await client.query('delete from clients where id = $1', [id]);
  });

  it('a business needs a name; an individual has none', async () => {
    const codes: (string | null)[] = [];
    for (const sql of [
      `insert into clients (first_name, last_name, email, kind) values ('A', 'B', 'nb1@example.test', 'business')`,
      `insert into clients (first_name, last_name, email, kind, business_name) values ('A', 'B', 'nb2@example.test', 'business', '  ')`,
      `insert into clients (first_name, last_name, email, business_name) values ('A', 'B', 'nb3@example.test', 'Named')`,
      `insert into clients (first_name, last_name, email, kind) values ('A', 'B', 'nb4@example.test', 'partnership')`,
    ]) {
      try {
        await client.query(sql);
        codes.push(null);
      } catch (err) {
        codes.push((err as { code?: string }).code ?? null);
      }
    }
    expect(codes).toEqual(['23514', '23514', '23514', '23514']);
  });

  it('a business is filed under an individual only, and an account never changes kind', async () => {
    const codes: (string | null)[] = [];
    const attempts: [string, unknown[]][] = [
      [
        `insert into clients (first_name, last_name, email, kind, business_name, parent_client_id)
         values ('A', 'B', 'p1@example.test', 'business', 'Sub Biz', $1)`,
        [ids.heron],
      ],
      [`update clients set parent_client_id = $1 where id = $2`, [ids.other, ids.other]],
      [`update clients set parent_client_id = $1 where id = $2`, [ids.household, ids.other]],
      [
        `update clients set kind = 'business', business_name = 'Now A Biz' where id = $1`,
        [ids.other],
      ],
    ];
    for (const [sql, params] of attempts) {
      try {
        await client.query(sql, params);
        codes.push(null);
      } catch (err) {
        codes.push((err as { code?: string }).code ?? null);
      }
    }
    expect(codes).toEqual(['23514', '23514', '23514', '23514']);
  });

  it('a person has one access row per account', async () => {
    let code: string | null = null;
    try {
      await addAccess(ids.heron, 'riley.partner@example.test', 'Riley', RILEY);
    } catch (err) {
      code = (err as { code?: string }).code ?? null;
    }
    expect(code).toBe('23505');
  });

  it('every account of one person uses the same sign-in', async () => {
    let code: string | null = null;
    try {
      // Riley added to another account with a different sign-in.
      await addAccess(ids.sandbar, 'riley.partner@example.test', 'Riley', SPARE);
    } catch (err) {
      code = (err as { code?: string }).code ?? null;
    }
    expect(code).toBe('23514');

    code = null;
    try {
      // One sign-in used by two different emails.
      await addAccess(ids.sandbar, 'someone.else@example.test', 'Someone', RILEY);
    } catch (err) {
      code = (err as { code?: string }).code ?? null;
    }
    expect(code).toBe('23514');
  });

  it('all of a person’s rows can move to a new sign-in in one step', async () => {
    await client.query(`update client_users set auth_user_id = $1 where email = $2`, [
      SPARE,
      'jordan.example@example.test',
    ]);
    const { rows } = await client.query(
      `select distinct auth_user_id from client_users where email = 'jordan.example@example.test' and status <> 'removed'`,
    );
    expect(rows.map((r) => r.auth_user_id)).toEqual([SPARE]);
    await client.query(`update client_users set auth_user_id = $1 where email = $2`, [
      JORDAN,
      'jordan.example@example.test',
    ]);
  });

  it('a removed row may keep an old sign-in', async () => {
    const id = await addAccess(ids.other, 'riley.partner@example.test', 'Riley', RILEY);
    await client.query(
      `update client_users set status = 'removed', auth_user_id = $1 where id = $2`,
      [SPARE, id],
    );
    await client.query('delete from client_users where id = $1', [id]);
  });
});

describe('update SQL', () => {
  it('starts with the migration body', () => {
    const body = (sql: string) => sql.replace(/^(--[^\n]*\n)+\n/, '');
    const migration = readFileSync(join(root, 'supabase', 'migrations', MIGRATION), 'utf8');
    expect(body(UPDATE_SQL).startsWith(body(migration).trimEnd())).toBe(true);
  });

  it('upgrades an existing database and can run twice', async () => {
    const db = await createTestDatabase({ stopBefore: MIGRATION });
    try {
      await db.client.query(`insert into auth.users (id, email) values ($1, 'old@example.test')`, [
        CASEY,
      ]);
      const { rows } = await db.client.query(
        `insert into clients (first_name, last_name, email, status) values ('Old', 'Client', 'old@example.test', 'active') returning id`,
      );
      await db.client.query(
        `insert into client_users (client_id, email, first_name, role, status, auth_user_id)
         values ($1, 'old@example.test', 'Old', 'primary', 'active', $2)`,
        [rows[0].id, CASEY],
      );
      const first = await db.client.query(UPDATE_SQL);
      const report = (Array.isArray(first) ? first.at(-1) : first) as pg.QueryResult;
      expect(report.rows).toEqual(
        expect.arrayContaining([
          { what: 'accounts', detail: 'individual', how_many: 1 },
          { what: 'people with more than one account', detail: '', how_many: 0 },
        ]),
      );
      await db.client.query(UPDATE_SQL);

      const kind = await db.client.query('select kind, business_name from clients');
      expect(kind.rows).toEqual([{ kind: 'individual', business_name: null }]);
      const seen = await asRole(db.client, 'authenticated', CASEY, (q) =>
        q('select id from clients'),
      );
      expect(seen.rows.map((r) => r.id)).toEqual([rows[0].id]);
      const fn = await db.client.query(
        `select count(*)::int as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
         where s.nspname = 'private' and p.proname = 'current_client_id'`,
      );
      expect(fn.rows[0].n).toBe(0);
    } finally {
      await db.drop();
    }
  }, 60_000);
});
