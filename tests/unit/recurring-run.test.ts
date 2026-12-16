import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The daily job against a stand-in database: what it creates, when, and what it leaves alone.
 * Fake people only.
 */

type Row = Record<string, unknown>;
interface Query {
  table: string;
  ops: [string, ...unknown[]][];
}

const state = vi.hoisted(() => ({
  schedules: [] as Row[],
  existing: new Set<string>(), // "scheduleId|periodStart" already created
  queries: [] as { table: string; ops: [string, ...unknown[]][] }[],
  inserted: [] as Row[],
  updates: [] as { values: Row; filters: [string, unknown][] }[],
}));

const notify = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
const audit = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));

vi.mock('@/lib/requests/notify', () => ({ notifyDocumentsRequested: notify }));
vi.mock('@/lib/audit', () => ({ audit }));
vi.mock('@/lib/supabase/admin', () => ({
  serviceSupabase: () => ({
    from(table: string) {
      const q: Query = { table, ops: [] };
      state.queries.push(q);
      const builder: Record<string | symbol, unknown> = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === 'then')
              return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
                Promise.resolve()
                  .then(() => respond(q))
                  .then(resolve, reject);
            return (...args: unknown[]) => {
              q.ops.push([String(prop), ...args]);
              return builder;
            };
          },
        },
      );
      return builder;
    },
  }),
}));

function respond(q: Query): { data: unknown; error: null } {
  const first = q.ops[0]?.[0];
  if (q.table === 'request_schedules' && first === 'select')
    return { data: state.schedules, error: null };
  if (q.table === 'document_requests' && first === 'upsert') {
    const rows = q.ops[0]![1] as Row[];
    const fresh = rows.filter((r) => {
      const key = `${String(r.schedule_id)}|${String(r.period_start)}`;
      if (state.existing.has(key)) return false;
      state.existing.add(key);
      return true;
    });
    state.inserted.push(...fresh);
    return { data: fresh.map((_, i) => ({ id: `req-${state.inserted.length - i}` })), error: null };
  }
  if (q.table === 'request_schedules' && first === 'update') {
    state.updates.push({
      values: q.ops[0]![1] as Row,
      filters: q.ops.filter((o) => o[0] === 'eq').map((o) => [o[1] as string, o[2]]),
    });
    return { data: null, error: null };
  }
  throw new Error(`Unexpected query on ${q.table}: ${first}`);
}

const { runRecurringRequests, repeatProblem } = await import('@/lib/recurring/run');

const CLIENT = {
  status: 'active',
  kind: 'individual',
  business_name: null,
  // The account's repeating requests (just this one unless a test adds more).
  request_schedules: [{ document_type_id: 'type-1' }],
};
const PAYROLL = {
  active: true,
  kind: 'upload',
  form_schema: null,
  requires_year: true,
  target_subfolder: 'Individual/Payroll/{year}',
};

function schedule(overrides: Row = {}): Row {
  return {
    id: 'sched-1',
    client_id: 'client-1',
    document_type_id: 'type-1',
    seq: 1,
    frequency: 'semimonthly',
    start_date: '2026-12-01',
    day_a: 1,
    day_b: 16,
    send_anchor: 'end',
    send_offset_days: 0,
    due_days: 3,
    business_name: null,
    note_to_client: 'Thanks, Morgan!',
    notify: true,
    next_period_start: '2026-12-01',
    clients: CLIENT,
    document_types: PAYROLL,
    ...overrides,
  };
}

// 11:00 in Ocala (16:00 UTC in December).
const at = (date: string) => new Date(`${date}T16:00:00Z`);

beforeEach(() => {
  state.schedules = [];
  state.existing = new Set();
  state.queries = [];
  state.inserted = [];
  state.updates = [];
  notify.mockClear();
  audit.mockClear();
});

describe('runRecurringRequests', () => {
  it('creates the period request on its send date, moves on and emails once', async () => {
    state.schedules = [schedule()];
    const summary = await runRecurringRequests(at('2026-12-15'));

    expect(summary).toEqual({ due: 1, created: 1, skipped: 0, emailed: 1, failed: 0 });
    expect(state.inserted).toEqual([
      expect.objectContaining({
        client_id: 'client-1',
        document_type_id: 'type-1',
        schedule_id: 'sched-1',
        period_start: '2026-12-01',
        period_end: '2026-12-15',
        due_date: '2026-12-18',
        tax_year: 2026,
        business_name: null,
        note_to_client: 'Thanks, Morgan!',
        requested_by: null,
        // The only repeating payroll form on the account: no number.
        series: null,
      }),
    ]);
    // Moved to the next period, only if nobody else moved it first.
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]!.values).toMatchObject({ next_period_start: '2026-12-16' });
    expect(state.updates[0]!.filters).toEqual([
      ['id', 'sched-1'],
      ['next_period_start', '2026-12-01'],
    ]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      { actorType: 'system', actorId: null },
      'client-1',
      ['req-1'],
      { note: 'Thanks, Morgan!' },
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: 'system',
        action: 'request.created',
        metadata: { client_id: 'client-1', schedule_id: 'sched-1' },
      }),
    );
  });

  it('does nothing before the send date', async () => {
    state.schedules = [schedule()];
    const summary = await runRecurringRequests(at('2026-12-14'));
    expect(summary).toEqual({ due: 0, created: 0, skipped: 0, emailed: 0, failed: 0 });
    expect(state.inserted).toEqual([]);
    expect(state.updates).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('only looks at active schedules that could be due', async () => {
    await runRecurringRequests(at('2026-12-15'));
    const load = state.queries.find((q) => q.table === 'request_schedules')!;
    expect(load.ops).toContainEqual(['eq', 'active', true]);
    // A request can go out up to 14 days before its period starts.
    expect(load.ops).toContainEqual(['lte', 'next_period_start', '2026-12-30']);
  });

  it('catches up on missed periods, oldest first, without creating future ones', async () => {
    state.schedules = [
      schedule({ frequency: 'monthly', day_b: null, next_period_start: '2026-10-01' }),
    ];
    const summary = await runRecurringRequests(at('2026-12-15'));
    expect(summary.created).toBe(2);
    expect(state.inserted.map((r) => [r.period_start, r.period_end])).toEqual([
      ['2026-10-01', '2026-10-31'],
      ['2026-11-01', '2026-11-30'],
    ]);
    expect(state.updates[0]!.values).toMatchObject({ next_period_start: '2026-12-01' });
    // One email for both.
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('never creates the same period twice when it runs again', async () => {
    state.schedules = [schedule()];
    await runRecurringRequests(at('2026-12-15'));
    // Another run that still sees the old position (for example two runs at once).
    const second = await runRecurringRequests(at('2026-12-15'));
    expect(state.inserted).toHaveLength(1);
    expect(second.created).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('skips (and moves past) periods for archived clients and turned-off documents', async () => {
    state.schedules = [
      schedule({ id: 'a', clients: { ...CLIENT, status: 'archived' } }),
      schedule({ id: 'b', document_types: { ...PAYROLL, active: false } }),
    ];
    const summary = await runRecurringRequests(at('2026-12-15'));
    expect(summary).toEqual({ due: 2, created: 0, skipped: 2, emailed: 0, failed: 0 });
    expect(state.inserted).toEqual([]);
    expect(state.updates.map((u) => u.values.next_period_start)).toEqual([
      '2026-12-16',
      '2026-12-16',
    ]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not email when the schedule says not to', async () => {
    state.schedules = [schedule({ notify: false })];
    const summary = await runRecurringRequests(at('2026-12-15'));
    expect(summary.created).toBe(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it("files a business account's requests under the business", async () => {
    state.schedules = [
      schedule({
        clients: { status: 'active', kind: 'business', business_name: 'Sample Farms LLC' },
        document_types: { ...PAYROLL, target_subfolder: 'Businesses/{business}/{year}' },
      }),
    ];
    await runRecurringRequests(at('2026-12-15'));
    expect(state.inserted[0]).toMatchObject({ business_name: 'Sample Farms LLC' });
  });

  it('numbers requests when the account repeats the same document more than once', async () => {
    const twoPayrolls = {
      ...CLIENT,
      request_schedules: [
        { document_type_id: 'type-1' },
        { document_type_id: 'type-1' },
        { document_type_id: 'type-2' },
      ],
    };
    state.schedules = [
      schedule({ id: 'a', seq: 1, clients: twoPayrolls }),
      schedule({ id: 'b', seq: 2, clients: twoPayrolls, note_to_client: 'Second crew' }),
      schedule({ id: 'c', seq: 1, document_type_id: 'type-2', clients: twoPayrolls }),
    ];
    await runRecurringRequests(at('2026-12-15'));
    expect(state.inserted.map((r) => [r.schedule_id, r.series])).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', null],
    ]);
  });

  it('leaves the tax year empty for documents without one', async () => {
    state.schedules = [schedule({ document_types: { ...PAYROLL, requires_year: false } })];
    await runRecurringRequests(at('2026-12-15'));
    expect(state.inserted[0]).toMatchObject({ tax_year: null });
  });

  it('leaves out the note when one email covers requests with different notes', async () => {
    state.schedules = [
      schedule({ id: 'a' }),
      schedule({ id: 'b', document_type_id: 'type-2', note_to_client: 'Mileage log too' }),
    ];
    await runRecurringRequests(at('2026-12-15'));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![3]).toEqual({ note: null });
  });
});

describe('repeatProblem', () => {
  const form = (allowAddRows: boolean) => ({
    version: 1,
    fields: [
      {
        id: 'checks',
        type: 'table',
        label: 'Checks',
        ...(allowAddRows ? { allowAddRows: true } : {}),
        columns: [
          { id: 'check_no', label: 'Check number', type: 'text', source: 'office' },
          { id: 'memo', label: 'Memo', type: 'text', source: 'client' },
        ],
      },
    ],
  });

  it('lets upload documents repeat', () => {
    expect(repeatProblem({ active: true, kind: 'upload', form_schema: null })).toBeNull();
  });

  it('refuses turned-off documents', () => {
    expect(repeatProblem({ active: false, kind: 'upload', form_schema: null })).toMatch(/off/);
  });

  it('refuses a form whose rows the office must fill in each time', () => {
    expect(repeatProblem({ active: true, kind: 'form', form_schema: form(false) })).toMatch(
      /rows filled in by the office/,
    );
  });

  it('lets a form repeat when the client can add the rows', () => {
    expect(repeatProblem({ active: true, kind: 'form', form_schema: form(true) })).toBeNull();
  });
});
