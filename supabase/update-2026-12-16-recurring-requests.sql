-- One-time database update for December 16, 2026 (repeating document requests: weekly,
-- every 2 weeks, twice a month or monthly, set for each client or business, numbered when an
-- account has several for the same document, with short file names). Paste into the
-- Supabase SQL editor and run BEFORE merging the repeating requests pull request. Safe to
-- run more than once: if you ran an earlier copy of this file, run this one too. Same as
-- supabase/migrations/20261216000001_recurring_requests.sql, plus a short report at the end.

-- ---------------------------------------------------------------------------
-- request_schedules
-- ---------------------------------------------------------------------------
create table if not exists public.request_schedules (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  document_type_id uuid not null references public.document_types (id) on delete cascade,
  frequency text not null,
  -- Weekly and every 2 weeks: the first period starts here. Monthly and twice a month: the
  -- schedule starts with the period that includes it.
  start_date date not null,
  -- Monthly: the day each period starts. Twice a month: the first and second start days.
  day_a smallint,
  day_b smallint,
  -- The request goes out send_offset_days after (or before) the period's first or last day.
  send_anchor text not null default 'end',
  send_offset_days smallint not null default 0,
  -- Due this many days after it goes out; null for no due date.
  due_days smallint,
  business_name text,
  note_to_client text,
  notify boolean not null default true,
  active boolean not null default true,
  -- The next period to ask for. The daily job moves it forward.
  next_period_start date not null,
  last_created_at timestamptz,
  created_by uuid references public.admins (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.request_schedules drop constraint if exists request_schedules_frequency_check;
alter table public.request_schedules
  add constraint request_schedules_frequency_check
  check (frequency in ('weekly', 'biweekly', 'semimonthly', 'monthly'));

alter table public.request_schedules drop constraint if exists request_schedules_days_check;
alter table public.request_schedules
  add constraint request_schedules_days_check check (
    (frequency in ('weekly', 'biweekly') and day_a is null and day_b is null)
    or (frequency = 'monthly' and day_a is not null and day_a between 1 and 28
        and day_b is null)
    or (frequency = 'semimonthly' and day_a is not null and day_b is not null
        and day_a between 1 and 28 and day_b between 1 and 28 and day_b > day_a)
  );

alter table public.request_schedules drop constraint if exists request_schedules_send_check;
alter table public.request_schedules
  add constraint request_schedules_send_check
  check (send_anchor in ('start', 'end') and send_offset_days between -14 and 14);

alter table public.request_schedules drop constraint if exists request_schedules_due_check;
alter table public.request_schedules
  add constraint request_schedules_due_check check (due_days is null or due_days between 0 and 60);

alter table public.request_schedules drop constraint if exists request_schedules_dates_check;
alter table public.request_schedules
  add constraint request_schedules_dates_check check (
    start_date between date '2020-01-01' and date '2100-12-31'
    and next_period_start between date '2019-01-01' and date '2101-12-31'
  );

alter table public.request_schedules drop constraint if exists request_schedules_text_check;
alter table public.request_schedules
  add constraint request_schedules_text_check check (
    (business_name is null or char_length(btrim(business_name)) between 1 and 120)
    and (note_to_client is null or char_length(note_to_client) <= 1000)
  );

create index if not exists request_schedules_client on public.request_schedules (client_id);
create index if not exists request_schedules_due
  on public.request_schedules (next_period_start)
  where active;

drop trigger if exists request_schedules_set_updated_at on public.request_schedules;
create trigger request_schedules_set_updated_at
  before update on public.request_schedules
  for each row execute function private.set_updated_at();

alter table public.request_schedules enable row level security;
revoke all on public.request_schedules from anon, authenticated;
grant all on public.request_schedules to service_role;

-- Several repeating requests for the same document on one account are numbered
-- ("Payroll Form 1", "Payroll Form 2"). A new one takes the lowest number that is free.
alter table public.request_schedules add column if not exists seq smallint not null default 1;

alter table public.request_schedules drop constraint if exists request_schedules_seq_check;
alter table public.request_schedules
  add constraint request_schedules_seq_check check (seq between 1 and 99);

-- Schedules set up before numbering all have 1: number them in the order they were made.
update public.request_schedules s
set seq = numbered.n
from (
  select id,
         row_number() over (partition by client_id, document_type_id order by created_at, id) as n,
         count(*) over (partition by client_id, document_type_id, seq) as same
  from public.request_schedules
) numbered
where numbered.id = s.id and numbered.same > 1 and s.seq <> numbered.n;

create unique index if not exists request_schedules_number
  on public.request_schedules (client_id, document_type_id, seq);

-- ---------------------------------------------------------------------------
-- document_requests: the period a repeating request covers
-- ---------------------------------------------------------------------------
alter table public.document_requests
  add column if not exists schedule_id uuid
    references public.request_schedules (id) on delete set null,
  add column if not exists period_start date,
  add column if not exists period_end date;

alter table public.document_requests drop constraint if exists document_requests_period_check;
alter table public.document_requests
  add constraint document_requests_period_check check (
    (period_start is null and period_end is null)
    or (period_start is not null and period_end is not null
        and period_end >= period_start and period_end - period_start <= 62)
  );

-- One request per schedule and period (requests made by hand have no schedule).
create unique index if not exists document_requests_schedule_period
  on public.document_requests (schedule_id, period_start);

-- Which numbered repeating request this is, when the account has more than one for the
-- same document ("Payroll Form 2"); null otherwise.
alter table public.document_requests add column if not exists series smallint;

alter table public.document_requests drop constraint if exists document_requests_series_check;
alter table public.document_requests
  add constraint document_requests_series_check check (series is null or series between 1 and 99);

-- Clients see which period (and number) a request is for, never the schedule.
grant select (period_start, period_end, series) on public.document_requests to authenticated;

-- ---------------------------------------------------------------------------
-- File names: short, so paths still open on Windows through OneDrive. A repeating request
-- is named for its period instead of the day it was sent (JSmith_PayrollForm_2026-12-01to15
-- .pdf); others keep the day it was sent (JSmith_W2_2025_2026-11-12.pdf).
-- ---------------------------------------------------------------------------
alter table public.document_types
  alter column naming_template
  set default '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{PeriodOrDate}.{ext}';

-- Types still on an earlier default move to the new one; templates set by hand stay.
update public.document_types
set naming_template = '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{PeriodOrDate}.{ext}'
where naming_template in (
  '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{YYYY-MM-DD}.{ext}',
  '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}][_{Period}]_{YYYY-MM-DD}.{ext}'
);

-- Report: the new table and columns are in place, and how many document types use the
-- new short file names.
select 'repeating requests set up' as what, count(*)::int as how_many
from public.request_schedules
union all
select 'requests with a period', count(*)::int
from public.document_requests
where period_start is not null
union all
select 'document types using the short file names', count(*)::int
from public.document_types
where naming_template like '%{PeriodOrDate}%';
