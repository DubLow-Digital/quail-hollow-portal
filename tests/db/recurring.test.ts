import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { asRole, createTestDatabase, errorCode } from './harness';

/**
 * Repeating document requests. A made-up client, Morgan Sample, has a payroll form every
 * 2 weeks. Quinn Elsewhere is a different client.
 */

const root = join(import.meta.dirname, '..', '..');
const MIGRATION = '20261216000001_recurring_requests.sql';
const UPDATE_SQL = readFileSync(
  join(root, 'supabase', 'update-2026-12-16-recurring-requests.sql'),
  'utf8',
);
const OLD_DEFAULT = '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{YYYY-MM-DD}.{ext}';
const NEW_DEFAULT = '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}][_{Period}]_{YYYY-MM-DD}.{ext}';

const MORGAN = '00000000-0000-4000-8000-0000000000a1';
const QUINN = '00000000-0000-4000-8000-0000000000b2';

let client: pg.Client;
let drop: () => Promise<void>;
const ids: Record<string, string> = {};

async function insertClient(first: string, last: string, email: string): Promise<string> {
  const { rows } = await client.query(
    `insert into clients (first_name, last_name, email, status) values ($1, $2, $3, 'active') returning id`,
    [first, last, email],
  );
  return rows[0].id;
}

async function insertSchedule(clientId: string, extra: Record<string, unknown> = {}) {
  const values = {
    client_id: clientId,
    document_type_id: ids.type,
    frequency: 'biweekly',
    start_date: '2026-12-07',
    next_period_start: '2026-12-07',
    ...extra,
  };
  const keys = Object.keys(values);
  const { rows } = await client.query(
    `insert into request_schedules (${keys.join(', ')})
     values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
    Object.values(values),
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  ({ client, drop } = await createTestDatabase());
  await client.query(
    `insert into auth.users (id, email) values ($1, 'morgan.sample@example.test'), ($2, 'quinn.elsewhere@example.test')`,
    [MORGAN, QUINN],
  );
  ids.morgan = await insertClient('Morgan', 'Sample', 'morgan.sample@example.test');
  ids.quinn = await insertClient('Quinn', 'Elsewhere', 'quinn.elsewhere@example.test');
  for (const [key, sub] of [
    ['morgan', MORGAN],
    ['quinn', QUINN],
  ] as const) {
    await client.query(
      `insert into client_users (client_id, email, first_name, last_name, role, status, auth_user_id)
       select id, email, first_name, last_name, 'primary', 'active', $2 from clients where id = $1`,
      [ids[key], sub],
    );
  }
  const type = await client.query(
    `insert into document_types (name, slug_for_filename, accepted_mime, max_mb, target_subfolder)
     values ('Payroll Form', 'Payroll', array['application/pdf'], 25, 'Payroll/{year}') returning id, naming_template`,
  );
  ids.type = type.rows[0].id;
  ids.typeTemplate = type.rows[0].naming_template;
  ids.schedule = await insertSchedule(ids.morgan!, { due_days: 3, note_to_client: 'Hours please' });
  ids.quinnSchedule = await insertSchedule(ids.quinn!);
  const request = await client.query(
    `insert into document_requests (client_id, document_type_id, schedule_id, period_start, period_end, due_date)
     values ($1, $2, $3, '2026-12-07', '2026-12-20', '2026-12-23') returning id`,
    [ids.morgan, ids.type, ids.schedule],
  );
  ids.request = request.rows[0].id;
}, 60_000);

afterAll(async () => {
  await drop?.();
});

describe('request_schedules', () => {
  it('cannot be read or changed by clients or anonymous visitors', async () => {
    for (const [role, sub] of [
      ['authenticated', MORGAN],
      ['anon', null],
    ] as const) {
      await asRole(client, role, sub, async (q) => {
        expect(await errorCode(q, 'select id from request_schedules')).toBe('42501');
        expect(
          await errorCode(q, `update request_schedules set active = false where id = $1`, [
            ids.schedule,
          ]),
        ).toBe('42501');
        expect(
          await errorCode(
            q,
            `insert into request_schedules (client_id, document_type_id, frequency, start_date, next_period_start)
             values ($1, $2, 'weekly', '2026-12-07', '2026-12-07')`,
            [ids.morgan, ids.type],
          ),
        ).toBe('42501');
      });
    }
  });

  it('has row level security switched on', async () => {
    const { rows } = await client.query(
      `select relrowsecurity from pg_class where oid = 'public.request_schedules'::regclass`,
    );
    expect(rows[0].relrowsecurity).toBe(true);
  });

  it('accepts each frequency with the right days only', async () => {
    const bad = async (extra: Record<string, unknown>) => {
      await client.query('savepoint s');
      try {
        await insertSchedule(ids.morgan!, extra);
        await client.query('release savepoint s');
        return false;
      } catch {
        await client.query('rollback to savepoint s');
        return true;
      }
    };
    await client.query('begin');
    try {
      expect(await bad({ frequency: 'monthly', day_a: 1 })).toBe(false);
      expect(await bad({ frequency: 'semimonthly', day_a: 1, day_b: 16 })).toBe(false);
      expect(await bad({ frequency: 'weekly' })).toBe(false);
      expect(await bad({ frequency: 'daily' })).toBe(true);
      expect(await bad({ frequency: 'monthly' })).toBe(true);
      expect(await bad({ frequency: 'monthly', day_a: 31 })).toBe(true);
      expect(await bad({ frequency: 'semimonthly', day_a: 16, day_b: 1 })).toBe(true);
      expect(await bad({ frequency: 'weekly', day_a: 3 })).toBe(true);
      expect(await bad({ send_offset_days: 30 })).toBe(true);
      expect(await bad({ send_anchor: 'middle' })).toBe(true);
      expect(await bad({ due_days: 90 })).toBe(true);
      expect(await bad({ start_date: '1999-01-01' })).toBe(true);
      expect(await bad({ note_to_client: 'x'.repeat(1001) })).toBe(true);
    } finally {
      await client.query('rollback');
    }
  });

  it('goes away with its client, and its requests keep their period', async () => {
    await client.query('begin');
    try {
      await client.query('delete from request_schedules where id = $1', [ids.schedule]);
      const { rows } = await client.query(
        'select schedule_id, period_start::text, period_end::text from document_requests where id = $1',
        [ids.request],
      );
      expect(rows[0]).toEqual({
        schedule_id: null,
        period_start: '2026-12-07',
        period_end: '2026-12-20',
      });
    } finally {
      await client.query('rollback');
    }
    await client.query('begin');
    try {
      await client.query('delete from clients where id = $1', [ids.quinn]);
      const { rows } = await client.query(
        'select count(*)::int as n from request_schedules where id = $1',
        [ids.quinnSchedule],
      );
      expect(rows[0].n).toBe(0);
    } finally {
      await client.query('rollback');
    }
  });
});

describe('document_requests periods', () => {
  it('allows one request per schedule and period, and any number made by hand', async () => {
    await client.query('begin');
    try {
      const again = await client.query(
        `insert into document_requests (client_id, document_type_id, schedule_id, period_start, period_end)
         values ($1, $2, $3, '2026-12-07', '2026-12-20')
         on conflict (schedule_id, period_start) do nothing returning id`,
        [ids.morgan, ids.type, ids.schedule],
      );
      expect(again.rowCount).toBe(0);
      for (let i = 0; i < 2; i++) {
        await client.query(
          `insert into document_requests (client_id, document_type_id) values ($1, $2)`,
          [ids.morgan, ids.type],
        );
      }
    } finally {
      await client.query('rollback');
    }
  });

  it('needs both ends of a period, in order, and at most about two months long', async () => {
    await asRole(client, 'service_role', null, async (q) => {
      const insert = (start: string | null, end: string | null) =>
        errorCode(
          q,
          `insert into document_requests (client_id, document_type_id, period_start, period_end)
           values ($1, $2, $3, $4)`,
          [ids.morgan, ids.type, start, end],
        );
      expect(await insert('2026-12-01', null)).toBe('23514');
      expect(await insert('2026-12-15', '2026-12-01')).toBe('23514');
      expect(await insert('2026-01-01', '2026-06-30')).toBe('23514');
      expect(await insert('2026-12-01', '2026-12-31')).toBeNull();
    });
  });

  it('lets a client read the period of their own requests only, never the schedule', async () => {
    await asRole(client, 'authenticated', MORGAN, async (q) => {
      const own = await q('select id, period_start::text, period_end::text from document_requests');
      expect(own.rows).toEqual([
        { id: ids.request, period_start: '2026-12-07', period_end: '2026-12-20' },
      ]);
      expect(await errorCode(q, 'select schedule_id from document_requests')).toBe('42501');
    });
    await asRole(client, 'authenticated', QUINN, async (q) => {
      const other = await q('select id from document_requests');
      expect(other.rows).toEqual([]);
    });
  });
});

describe('file names', () => {
  it('gives new document types the default that includes the period', () => {
    expect(ids.typeTemplate).toBe(NEW_DEFAULT);
  });
});

describe('update SQL', () => {
  it('starts with the migration body', () => {
    const body = (sql: string) => sql.replace(/^(--[^\n]*\n)+\n/, '');
    const migration = readFileSync(join(root, 'supabase', 'migrations', MIGRATION), 'utf8');
    expect(body(UPDATE_SQL).startsWith(body(migration).trimEnd())).toBe(true);
  });

  it('upgrades an existing database, moves the old default file name, and can run twice', async () => {
    const db = await createTestDatabase({ stopBefore: MIGRATION });
    try {
      await db.client.query(
        `insert into document_types (name, slug_for_filename, accepted_mime, max_mb, naming_template)
         values ('Old Default', 'OldDefault', array['application/pdf'], 25, $1),
                ('Custom', 'Custom', array['application/pdf'], 25, '{LastName}_{DocSlug}.{ext}')`,
        [OLD_DEFAULT],
      );
      const first = await db.client.query(UPDATE_SQL);
      const report = (Array.isArray(first) ? first.at(-1) : first) as pg.QueryResult;
      expect(report.rows).toEqual(
        expect.arrayContaining([
          { what: 'repeating requests set up', how_many: 0 },
          { what: 'requests with a period', how_many: 0 },
        ]),
      );
      await db.client.query(UPDATE_SQL);
      const { rows } = await db.client.query(
        `select slug_for_filename, naming_template from document_types
         where slug_for_filename in ('OldDefault', 'Custom') order by slug_for_filename`,
      );
      expect(rows).toEqual([
        { slug_for_filename: 'Custom', naming_template: '{LastName}_{DocSlug}.{ext}' },
        { slug_for_filename: 'OldDefault', naming_template: NEW_DEFAULT },
      ]);
    } finally {
      await db.drop();
    }
  }, 60_000);
});
