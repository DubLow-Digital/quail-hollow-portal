import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { asRole, createTestDatabase, errorCode } from './harness';

/**
 * Forms (December 14, 2026). Proves the migration applies, that running the one-time update
 * file again changes nothing, that clients can read a form's questions but never drafts or
 * the office's rows, and that an unused upload-type "Check Register" becomes the form.
 * All names are obviously fake.
 */

const root = join(import.meta.dirname, '..', '..');
const FORMS_MIGRATION = '20261214000001_forms.sql';
const UPDATE_SQL = readFileSync(join(root, 'supabase', 'update-2026-12-14-forms.sql'), 'utf8');

const USER_A = '00000000-0000-4000-8000-0000000000a1';
const USER_B = '00000000-0000-4000-8000-0000000000b2';

const MINIMAL_FORM = JSON.stringify({
  version: 1,
  fields: [{ id: 'name', type: 'text', label: 'Name' }],
});

let client: pg.Client;
let drop: () => Promise<void>;
const ids: Record<string, string> = {};

async function snapshot(c: pg.Client) {
  const types = await c.query(
    `select id, name, kind, form_schema, slug_for_filename, target_subfolder, accepted_mime,
            max_mb, requires_year, requires_front_back, sort_order, updated_at
     from document_types order by name`,
  );
  const constraints = await c.query(
    `select conname from pg_constraint
     where conrelid in ('public.document_types'::regclass, 'public.document_requests'::regclass,
                        'public.form_drafts'::regclass)
     order by conname`,
  );
  const enumValues = await c.query(
    `select unnest(enum_range(null::public.capture_method))::text as v`,
  );
  return { types: types.rows, constraints: constraints.rows, enumValues: enumValues.rows };
}

beforeAll(async () => {
  ({ client, drop } = await createTestDatabase());

  await client.query(
    `insert into auth.users (id, email) values ($1, 'test.client@example.test'),
                                               ($2, 'pat.example@example.test')`,
    [USER_A, USER_B],
  );
  const admin = await client.query(
    `insert into admins (email, display_name) values ('admin@example.test', 'Test Admin') returning id`,
  );
  ids.admin = admin.rows[0].id;

  const clients = await client.query(
    `insert into clients (first_name, last_name, email, status, auth_user_id)
     values ('Test', 'Client', 'test.client@example.test', 'active', $1),
            ('Pat', 'Example', 'pat.example@example.test', 'active', $2)
     returning id, first_name`,
    [USER_A, USER_B],
  );
  for (const row of clients.rows) ids[`client_${row.first_name}`] = row.id;

  const users = await client.query(
    `insert into client_users (client_id, email, first_name, last_name, role, status, auth_user_id)
     values ($1, 'test.client@example.test', 'Test', 'Client', 'primary', 'active', $3),
            ($2, 'pat.example@example.test', 'Pat', 'Example', 'primary', 'active', $4)
     returning id, first_name`,
    [ids.client_Test, ids.client_Pat, USER_A, USER_B],
  );
  for (const row of users.rows) ids[`user_${row.first_name}`] = row.id;

  const types = await client.query(
    `select id, slug_for_filename from document_types where kind = 'form'`,
  );
  for (const row of types.rows) ids[`type_${row.slug_for_filename}`] = row.id;

  const reqs = await client.query(
    `insert into document_requests (client_id, document_type_id, status, requested_by, form_prefill)
     values ($1, $2, 'requested', $4,
             '{"checks":[{"check_number":"1001","date":"2026-01-05","amount":"10.00"}]}'),
            ($3, $2, 'requested', $4,
             '{"checks":[{"check_number":"2001","date":"2026-02-05","amount":"20.00"}]}'),
            ($1, $5, 'requested', $4, null)
     returning id`,
    [ids.client_Test, ids.type_CheckRegister, ids.client_Pat, ids.admin, ids.type_Dependents],
  );
  ids.req_A_checks = reqs.rows[0].id;
  ids.req_B_checks = reqs.rows[1].id;
  ids.req_A_dependents = reqs.rows[2].id;

  await client.query(
    `insert into form_drafts (request_id, client_id, data, updated_by)
     values ($1, $2, '{"checks":[{"paid_to":"Office Depot"}]}', $3),
            ($4, $5, '{"checks":[{"paid_to":"Staples"}]}', $6)`,
    [
      ids.req_A_checks,
      ids.client_Test,
      ids.user_Test,
      ids.req_B_checks,
      ids.client_Pat,
      ids.user_Pat,
    ],
  );
}, 60_000);

afterAll(async () => {
  await drop?.();
});

describe('forms migration', () => {
  it('seeds the Dependent Card and Check Register as PDF forms', async () => {
    const rows = await client.query(
      `select name, kind, slug_for_filename, target_subfolder, accepted_mime, max_mb,
              requires_year, requires_front_back, form_schema->>'version' as version
       from document_types where kind = 'form' order by name`,
    );
    expect(rows.rows).toEqual([
      {
        name: 'Check Register',
        kind: 'form',
        slug_for_filename: 'CheckRegister',
        target_subfolder: 'Bookkeeping',
        accepted_mime: ['application/pdf'],
        max_mb: 20,
        requires_year: false,
        requires_front_back: false,
        version: '1',
      },
      {
        name: 'Dependent Card',
        kind: 'form',
        slug_for_filename: 'Dependents',
        target_subfolder: 'Dependents',
        accepted_mime: ['application/pdf'],
        max_mb: 20,
        requires_year: true,
        requires_front_back: false,
        version: '1',
      },
    ]);
  });

  it('leaves every existing document type as a file upload', async () => {
    const rows = await client.query(
      `select count(*)::int as n from document_types where kind = 'upload' and form_schema is not null`,
    );
    expect(rows.rows[0].n).toBe(0);
    const license = await client.query(
      `select kind from document_types where slug_for_filename = 'DriversLicense'`,
    );
    expect(license.rows).toEqual([{ kind: 'upload' }]);
  });

  it('running the one-time update file again changes nothing', async () => {
    const before = await snapshot(client);
    await client.query(UPDATE_SQL);
    await client.query(UPDATE_SQL);
    expect(await snapshot(client)).toEqual(before);
  });
});

describe('form constraints', () => {
  const insertType =
    (q: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) =>
    (
      name: string,
      kind: string,
      schema: string | null,
      mime = '{application/pdf}',
      frontBack = false,
    ) =>
      errorCode(
        q,
        `insert into document_types (name, slug_for_filename, kind, form_schema, accepted_mime,
                                     requires_front_back)
         values ($1, 'Probe', $2, $3::jsonb, $4::text[], $5)`,
        [name, kind, schema, mime, frontBack],
      );

  it('a form needs its questions, and an upload cannot have any', async () => {
    await asRole(client, 'service_role', null, async (q) => {
      const add = insertType(q);
      expect(await add('Form without questions', 'form', null)).toBe('23514');
      expect(await add('Upload with questions', 'upload', MINIMAL_FORM)).toBe('23514');
      expect(await add('Unknown kind', 'survey', MINIMAL_FORM)).toBe('23514');
      expect(await add('Questions as a list', 'form', '[]')).toBe('23514');
      expect(await add('Good form', 'form', MINIMAL_FORM)).toBeNull();
    });
  });

  it('a form is always sent as one PDF', async () => {
    await asRole(client, 'service_role', null, async (q) => {
      const add = insertType(q);
      expect(await add('Image form', 'form', MINIMAL_FORM, '{image/jpeg}')).toBe('23514');
      expect(await add('Two-sided form', 'form', MINIMAL_FORM, '{application/pdf}', true)).toBe(
        '23514',
      );
    });
  });

  it('caps the size of questions, rows and drafts', async () => {
    const big = JSON.stringify({ version: 1, fields: [], pad: 'x'.repeat(70_000) });
    const huge = JSON.stringify({ rows: 'x'.repeat(270_000) });
    await asRole(client, 'service_role', null, async (q) => {
      expect(await insertType(q)('Huge form', 'form', big)).toBe('23514');
      expect(
        await errorCode(q, `update document_requests set form_prefill = $1::jsonb where id = $2`, [
          huge,
          ids.req_A_checks,
        ]),
      ).toBe('23514');
      expect(
        await errorCode(q, `update document_requests set form_prefill = '[]' where id = $1`, [
          ids.req_A_checks,
        ]),
      ).toBe('23514');
      expect(
        await errorCode(q, `update form_drafts set data = $1::jsonb where request_id = $2`, [
          huge,
          ids.req_A_checks,
        ]),
      ).toBe('23514');
    });
  });

  it('uploads can be marked as coming from a form', async () => {
    await asRole(client, 'service_role', null, async (q) => {
      const r = await q(`select 'form'::public.capture_method as m`);
      expect(r.rows[0].m).toBe('form');
    });
  });

  it('a draft goes away when its request is cancelled', async () => {
    await asRole(client, 'service_role', null, async (q) => {
      await q(`delete from document_requests where id = $1`, [ids.req_A_checks]);
      const left = await q(`select count(*)::int as n from form_drafts where request_id = $1`, [
        ids.req_A_checks,
      ]);
      expect(left.rows[0].n).toBe(0);
    });
    // asRole rolled the delete back.
    const still = await client.query(`select count(*)::int as n from form_drafts`);
    expect(still.rows[0].n).toBe(2);
  });
});

describe('client access to forms', () => {
  it("a client can read the questions of their own requests' forms", async () => {
    const rows = await asRole(client, 'authenticated', USER_A, (q) =>
      q(`select name, kind, form_schema->'fields'->1->>'type' as second from document_types
         order by name`),
    );
    expect(rows.rows).toEqual([
      { name: 'Check Register', kind: 'form', second: 'table' },
      { name: 'Dependent Card', kind: 'form', second: 'group' },
    ]);
  });

  it("a client cannot read the office's rows (form_prefill), even on their own request", async () => {
    const code = await asRole(client, 'authenticated', USER_A, (q) =>
      errorCode(q, 'select form_prefill from document_requests where id = $1', [ids.req_A_checks]),
    );
    expect(code).toBe('42501');
  });

  it('a client cannot read, write or delete drafts', async () => {
    await asRole(client, 'authenticated', USER_A, async (q) => {
      expect(await errorCode(q, 'select * from form_drafts')).toBe('42501');
      expect(await errorCode(q, 'select request_id from form_drafts')).toBe('42501');
      expect(
        await errorCode(
          q,
          `insert into form_drafts (request_id, client_id, data) values ($1, $2, '{}')`,
          [ids.req_A_dependents, ids.client_Test],
        ),
      ).toBe('42501');
      expect(await errorCode(q, `update form_drafts set data = '{}'`)).toBe('42501');
      expect(await errorCode(q, 'delete from form_drafts')).toBe('42501');
    });
  });

  it('a client cannot change form questions or the office rows', async () => {
    await asRole(client, 'authenticated', USER_A, async (q) => {
      expect(
        await errorCode(q, `update document_types set form_schema = $1::jsonb`, [MINIMAL_FORM]),
      ).toBe('42501');
      expect(
        await errorCode(q, `update document_requests set form_prefill = '{}' where id = $1`, [
          ids.req_A_checks,
        ]),
      ).toBe('42501');
    });
  });

  it('anonymous visitors cannot read forms, rows or drafts', async () => {
    await asRole(client, 'anon', null, async (q) => {
      expect(await errorCode(q, 'select * from form_drafts')).toBe('42501');
      expect(await errorCode(q, 'select form_prefill from document_requests')).toBe('42501');
      const types = await errorCode(q, 'select form_schema from document_types');
      if (types === null) {
        const rows = await q('select form_schema from document_types');
        expect(rows.rows).toEqual([]);
      } else {
        expect(types).toBe('42501');
      }
    });
  });
});

describe('converting an existing Check Register upload type', () => {
  async function databaseWithOldTypes(
    seed: (c: pg.Client) => Promise<void>,
  ): Promise<{ c: pg.Client; dropDb: () => Promise<void> }> {
    const db = await createTestDatabase({ stopBefore: FORMS_MIGRATION });
    await seed(db.client);
    await db.applyRest();
    return { c: db.client, dropDb: db.drop };
  }

  it('turns an unused "Check Roster" upload type into the form, keeping its name, file name and folder', async () => {
    const { c, dropDb } = await databaseWithOldTypes(async (c) => {
      await c.query(
        `insert into document_types (name, slug_for_filename, target_subfolder, accepted_mime,
                                     max_mb, requires_front_back, sort_order)
         values ('Check Roster', 'CheckRoster', 'Business/Checks', '{image/jpeg,application/pdf}',
                 50, true, 150)`,
      );
    });
    try {
      const rows = await c.query(
        `select name, kind, slug_for_filename, target_subfolder, accepted_mime, max_mb,
                requires_front_back, form_schema->'fields'->1->>'id' as table_id
         from document_types where kind = 'form' order by name`,
      );
      expect(rows.rows).toEqual([
        {
          name: 'Check Roster',
          kind: 'form',
          slug_for_filename: 'CheckRoster',
          target_subfolder: 'Business/Checks',
          accepted_mime: ['application/pdf'],
          max_mb: 20,
          requires_front_back: false,
          table_id: 'checks',
        },
        expect.objectContaining({ name: 'Dependent Card' }),
      ]);
      // No second check register was added, and re-running the update keeps it that way.
      await c.query(UPDATE_SQL);
      const count = await c.query(
        `select count(*)::int as n from document_types where name ilike 'check r%'`,
      );
      expect(count.rows[0].n).toBe(1);
    } finally {
      await dropDb();
    }
  });

  it('leaves a check register type alone once it has been requested', async () => {
    const { c, dropDb } = await databaseWithOldTypes(async (c) => {
      const t = await c.query(
        `insert into document_types (name, slug_for_filename, target_subfolder)
         values ('Check Register', 'CheckRegister', 'Bookkeeping') returning id`,
      );
      const cl = await c.query(
        `insert into clients (first_name, last_name, email, status)
         values ('Old', 'Request', 'old.request@example.test', 'active') returning id`,
      );
      await c.query(
        `insert into document_requests (client_id, document_type_id, status)
         values ($1, $2, 'uploaded')`,
        [cl.rows[0].id, t.rows[0].id],
      );
    });
    try {
      const rows = await c.query(
        `select name, kind from document_types where name in ('Check Register', 'Dependent Card')
         order by name`,
      );
      // The upload type keeps working for its request; the starter form is skipped because
      // the name is taken (the update file's report shows this so Todd can decide).
      expect(rows.rows).toEqual([
        { name: 'Check Register', kind: 'upload' },
        { name: 'Dependent Card', kind: 'form' },
      ]);
    } finally {
      await dropDb();
    }
  });
});
