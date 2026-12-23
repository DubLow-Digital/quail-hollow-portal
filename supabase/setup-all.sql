-- GENERATED FILE. Do not edit; run `npm run db:bundle` after changing a migration.
-- Paste into the Supabase SQL editor of a NEW project and run once.
-- Contains every migration in supabase/migrations, in order. No test or seed data.

-- >>> 20261113000001_init.sql
-- Quail Hollow Client Portal: core schema, row level security and helper functions.
--
-- Principles (see CLAUDE.md section 4):
--   * Every table has RLS enabled. Clients read only their own client record, requests,
--     uploads and the document types those requests reference. Clients never write directly.
--   * All admin work runs server side with the service role after an admin check.
--   * No file contents are stored. Uploads hold metadata only.
--   * The audit log holds IDs and event types only and is append-only.

create extension if not exists pgcrypto;

create schema if not exists private;
revoke all on schema private from public;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
create type public.client_status as enum ('invited', 'active', 'archived');
create type public.request_status as enum ('requested', 'uploaded', 'accepted', 'redo');
create type public.upload_status as enum ('pending', 'complete', 'failed');
create type public.actor_type as enum ('client', 'admin', 'system');
create type public.entity_type as enum ('individual', 'schedule_c', '1120s', '1065', 'other');
create type public.capture_method as enum ('photo', 'scan', 'file');

-- ---------------------------------------------------------------------------
-- Shared trigger: updated_at
-- ---------------------------------------------------------------------------
create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- admins
-- ---------------------------------------------------------------------------
create table public.admins (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email) and char_length(email) <= 254),
  display_name text not null default '' check (char_length(display_name) <= 200),
  ms_object_id text unique,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);

-- ---------------------------------------------------------------------------
-- clients
-- ---------------------------------------------------------------------------
create table public.clients (
  id uuid primary key default gen_random_uuid(),
  first_name text not null check (char_length(btrim(first_name)) between 1 and 100),
  last_name text not null check (char_length(btrim(last_name)) between 1 and 100),
  email text not null unique check (email = lower(email) and char_length(email) <= 254),
  phone text check (phone is null or char_length(phone) <= 30),
  entity_types public.entity_type[] not null default '{individual}',
  status public.client_status not null default 'invited',
  sharepoint_drive_id text,
  sharepoint_folder_id text,
  sharepoint_folder_path text check (sharepoint_folder_path is null or char_length(sharepoint_folder_path) <= 400),
  sharepoint_folder_web_url text check (sharepoint_folder_web_url is null or char_length(sharepoint_folder_web_url) <= 2000),
  auth_user_id uuid unique references auth.users (id) on delete set null,
  invited_at timestamptz,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A SharePoint folder can belong to only one client.
create unique index clients_sharepoint_folder_unique
  on public.clients (sharepoint_folder_id)
  where sharepoint_folder_id is not null;

create trigger clients_set_updated_at
  before update on public.clients
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- document_types
-- ---------------------------------------------------------------------------
create table public.document_types (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (char_length(btrim(name)) between 1 and 120),
  description text not null default '' check (char_length(description) <= 1000),
  slug_for_filename text not null check (slug_for_filename ~ '^[A-Za-z0-9-]{1,40}$'),
  naming_template text not null
    default '{FirstInitial}{LastName}_{DocSlug}[_{TaxYear}]_{YYYY-MM-DD}.{ext}'
    check (char_length(naming_template) <= 200),
  target_subfolder text not null default '' check (char_length(target_subfolder) <= 300),
  accepted_mime text[] not null default '{application/pdf,image/jpeg,image/png}'
    check (cardinality(accepted_mime) between 1 and 20),
  max_mb integer not null default 50 check (max_mb between 1 and 250),
  requires_year boolean not null default false,
  active boolean not null default true,
  sort_order integer not null default 100,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger document_types_set_updated_at
  before update on public.document_types
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- request bundles
-- ---------------------------------------------------------------------------
create table public.request_bundles (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (char_length(btrim(name)) between 1 and 120),
  description text not null default '' check (char_length(description) <= 500),
  created_at timestamptz not null default now()
);

create table public.request_bundle_items (
  bundle_id uuid not null references public.request_bundles (id) on delete cascade,
  document_type_id uuid not null references public.document_types (id) on delete cascade,
  sort_order integer not null default 100,
  primary key (bundle_id, document_type_id)
);

-- ---------------------------------------------------------------------------
-- document_requests
-- ---------------------------------------------------------------------------
create table public.document_requests (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  document_type_id uuid not null references public.document_types (id) on delete restrict,
  tax_year smallint check (tax_year is null or tax_year between 1990 and 2100),
  business_name text check (business_name is null or char_length(btrim(business_name)) between 1 and 120),
  note_to_client text check (note_to_client is null or char_length(note_to_client) <= 1000),
  redo_note text check (redo_note is null or char_length(redo_note) <= 1000),
  status public.request_status not null default 'requested',
  requested_by uuid references public.admins (id) on delete set null,
  requested_at timestamptz not null default now(),
  due_date date,
  status_changed_at timestamptz not null default now(),
  reviewed_by uuid references public.admins (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index document_requests_client_status_idx on public.document_requests (client_id, status);
create index document_requests_document_type_idx on public.document_requests (document_type_id);

create trigger document_requests_set_updated_at
  before update on public.document_requests
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- uploads (metadata only: file bytes go straight from the browser to SharePoint)
-- ---------------------------------------------------------------------------
create table public.uploads (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.document_requests (id) on delete cascade,
  client_id uuid not null references public.clients (id) on delete cascade,
  final_filename text not null check (char_length(final_filename) between 1 and 200),
  target_folder_id text not null,
  target_folder_path text not null check (char_length(target_folder_path) <= 400),
  sharepoint_item_id text,
  sharepoint_web_url text,
  declared_size_bytes bigint not null check (declared_size_bytes > 0),
  size_bytes bigint check (size_bytes is null or size_bytes > 0),
  mime text not null check (char_length(mime) <= 100),
  page_count integer check (page_count is null or page_count between 1 and 100),
  capture_method public.capture_method not null default 'file',
  status public.upload_status not null default 'pending',
  failure_reason text check (failure_reason is null or failure_reason ~ '^[a-z_]{1,60}$'),
  started_at timestamptz not null default now(),
  uploaded_at timestamptz,
  created_at timestamptz not null default now()
);

create index uploads_request_idx on public.uploads (request_id);
create index uploads_client_idx on public.uploads (client_id);
create index uploads_status_started_idx on public.uploads (status, started_at desc);

-- ---------------------------------------------------------------------------
-- audit_log (append-only, IDs and event types only)
-- ---------------------------------------------------------------------------
create table public.audit_log (
  id bigint generated always as identity primary key,
  actor_type public.actor_type not null,
  actor_id uuid,
  action text not null check (action ~ '^[a-z_]+(\.[a-z_]+)+$' and char_length(action) <= 80),
  target_type text check (target_type is null or target_type ~ '^[a-z_]{1,40}$'),
  target_id uuid,
  metadata jsonb not null default '{}'::jsonb
    check (jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 2048),
  ip inet,
  user_agent text check (user_agent is null or char_length(user_agent) <= 512),
  created_at timestamptz not null default now()
);

create index audit_log_created_idx on public.audit_log (created_at desc);
create index audit_log_actor_idx on public.audit_log (actor_type, actor_id, created_at desc);
create index audit_log_target_idx on public.audit_log (target_type, target_id, created_at desc);
create index audit_log_action_idx on public.audit_log (action, created_at desc);

create or replace function private.audit_log_is_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_log is append-only';
end;
$$;

create trigger audit_log_no_update
  before update or delete on public.audit_log
  for each statement execute function private.audit_log_is_append_only();

-- ---------------------------------------------------------------------------
-- rate_limits (keys are keyed hashes, never raw emails or IPs)
-- ---------------------------------------------------------------------------
create table public.rate_limits (
  key text primary key check (char_length(key) <= 200),
  window_start timestamptz not null,
  count integer not null check (count >= 0)
);

-- Fixed-window counter. Returns true when the call is within the limit.
create or replace function public.rate_limit_hit(p_key text, p_max integer, p_window_seconds integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_max < 1 or p_window_seconds < 1 then
    raise exception 'invalid rate limit parameters';
  end if;

  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, now(), 1)
  on conflict (key) do update
    set count = case
          when rl.window_start < now() - make_interval(secs => p_window_seconds) then 1
          else rl.count + 1
        end,
        window_start = case
          when rl.window_start < now() - make_interval(secs => p_window_seconds) then now()
          else rl.window_start
        end
  returning count into v_count;

  -- Opportunistic cleanup keeps the table small without a scheduler.
  if random() < 0.02 then
    delete from public.rate_limits where window_start < now() - interval '1 day';
  end if;

  return v_count <= p_max;
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS helper: the client record that belongs to the signed-in Supabase user.
-- Lives in the unexposed `private` schema. SECURITY DEFINER avoids recursive policy checks.
-- ---------------------------------------------------------------------------
create or replace function private.current_client_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select c.id
  from public.clients c
  where c.auth_user_id = auth.uid()
    and c.status <> 'archived'
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: start from nothing for anon/authenticated, then grant the minimum.
-- ---------------------------------------------------------------------------
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on function public.rate_limit_hit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer, integer) to service_role;

revoke all on function private.current_client_id() from public;
grant usage on schema private to authenticated;
grant execute on function private.current_client_id() to authenticated;

-- Column-level grants: clients never see SharePoint locations, admin IDs or templates.
grant select (id, first_name, last_name, email, status) on public.clients to authenticated;

grant select (
  id, client_id, document_type_id, tax_year, business_name, note_to_client, redo_note,
  status, requested_at, due_date, status_changed_at
) on public.document_requests to authenticated;

grant select (
  id, name, description, accepted_mime, max_mb, requires_year, sort_order
) on public.document_types to authenticated;

grant select (
  id, request_id, client_id, final_filename, size_bytes, mime, page_count,
  capture_method, status, started_at, uploaded_at
) on public.uploads to authenticated;

-- Service role keeps full access (it bypasses RLS) for server-side admin operations.
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant usage on schema private to service_role;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
alter table public.admins enable row level security;
alter table public.clients enable row level security;
alter table public.document_types enable row level security;
alter table public.request_bundles enable row level security;
alter table public.request_bundle_items enable row level security;
alter table public.document_requests enable row level security;
alter table public.uploads enable row level security;
alter table public.audit_log enable row level security;
alter table public.rate_limits enable row level security;

-- admins, request_bundles, request_bundle_items, audit_log, rate_limits:
-- no policies, so anon and authenticated can never read or write them.

create policy clients_select_own on public.clients
  for select to authenticated
  using (auth_user_id = (select auth.uid()) and status <> 'archived');

create policy document_requests_select_own on public.document_requests
  for select to authenticated
  using (client_id = (select private.current_client_id()));

create policy uploads_select_own on public.uploads
  for select to authenticated
  using (client_id = (select private.current_client_id()));

create policy document_types_select_requested on public.document_types
  for select to authenticated
  using (
    exists (
      select 1
      from public.document_requests r
      where r.document_type_id = document_types.id
        and r.client_id = (select private.current_client_id())
    )
  );

-- No insert, update or delete policies exist for anon or authenticated on any table.

-- >>> 20261113000002_reference_data.sql
-- Reference data: the starting document type library and request bundles.
-- Aleida can edit all of this from /admin/document-types and /admin/bundles.
-- Target subfolders are relative to each client's folder ("{LastName}, {FirstName}").
-- Tokens: {year} = the request's tax year, {business} = the request's business name.

insert into public.document_types
  (name, description, slug_for_filename, target_subfolder, accepted_mime, max_mb, requires_year, sort_order)
values
  ('Driver''s License (front and back)',
   'A clear picture of the front and back of your current driver''s license or state ID. Use "Scan document" to capture both sides as one file.',
   'DriversLicense', 'Individual/ID',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 25, false, 10),
  ('Social Security Card',
   'A clear picture of your Social Security card.',
   'SocialSecurityCard', 'Individual/ID',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 25, false, 20),
  ('Prior-Year Federal Tax Return',
   'Your complete federal return (Form 1040 and all schedules) for the year shown.',
   'FederalReturn', 'Individual/Tax Returns/{year}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 60, true, 30),
  ('Prior-Year State Tax Return',
   'Your complete state return for the year shown, if you filed one.',
   'StateReturn', 'Individual/Tax Returns/{year}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 60, true, 40),
  ('W-2',
   'Each W-2 you received from an employer for the year shown.',
   'W2', 'Individual/Income Documents/{year}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 25, true, 50),
  ('1099 (any)',
   'Any 1099 forms you received for the year shown (1099-NEC, 1099-INT, 1099-DIV, 1099-R, 1099-K and others).',
   '1099', 'Individual/Income Documents/{year}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 25, true, 60),
  ('Bank Statement',
   'Bank statements for the period requested. Download the PDF from your bank''s website if you can.',
   'BankStatement', 'Individual/Income Documents/{year}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 60, true, 70),
  ('Business Formation Documents',
   'Articles of organization or incorporation, operating agreement or bylaws for the business shown.',
   'BusinessFormation', 'Businesses/{business}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 60, false, 80),
  ('EIN Letter',
   'The IRS letter assigning your business its Employer Identification Number (CP 575 or 147C).',
   'EINLetter', 'Businesses/{business}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 25, false, 90),
  ('W-9',
   'A completed and signed Form W-9 for the business shown.',
   'W9', 'Businesses/{business}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 25, false, 100),
  ('Prior-Year Business Return',
   'The complete business return (1120-S, 1065 or Schedule C) for the year shown.',
   'BusinessReturn', 'Businesses/{business}/{year}',
   '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}', 60, true, 110)
on conflict (name) do nothing;

insert into public.request_bundles (name, description)
values
  ('New individual tax client', 'ID, Social Security card, prior-year returns and income forms.'),
  ('New business client', 'Formation documents, EIN letter, W-9, prior-year business return and statements.')
on conflict (name) do nothing;

insert into public.request_bundle_items (bundle_id, document_type_id, sort_order)
select b.id, t.id, t.sort_order
from public.request_bundles b
join public.document_types t on t.name in (
  'Driver''s License (front and back)',
  'Social Security Card',
  'Prior-Year Federal Tax Return',
  'Prior-Year State Tax Return',
  'W-2',
  '1099 (any)'
)
where b.name = 'New individual tax client'
on conflict do nothing;

insert into public.request_bundle_items (bundle_id, document_type_id, sort_order)
select b.id, t.id, t.sort_order
from public.request_bundles b
join public.document_types t on t.name in (
  'Driver''s License (front and back)',
  'Business Formation Documents',
  'EIN Letter',
  'W-9',
  'Prior-Year Business Return',
  'Bank Statement'
)
where b.name = 'New business client'
on conflict do nothing;

-- >>> 20261114000001_external_links.sql
-- Links from portal clients to the firm's Notion CRM and Lead Alchemist (via quail-hollow-sync).
-- Admin-only columns: no grant is added for `authenticated`, so clients cannot read them.

alter table public.clients
  add column notion_page_id text
    check (notion_page_id is null or notion_page_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  add column ghl_contact_id text
    check (ghl_contact_id is null or ghl_contact_id ~ '^[A-Za-z0-9]{6,64}$'),
  add column sync_state text not null default 'off'
    check (sync_state in ('off', 'pending', 'ok', 'error')),
  add column sync_error text
    check (sync_error is null or sync_error ~ '^[a-z_]{1,60}$'),
  add column synced_at timestamptz;

-- One portal client per Notion record and per Lead Alchemist contact.
create unique index clients_notion_page_unique
  on public.clients (notion_page_id)
  where notion_page_id is not null;

create unique index clients_ghl_contact_unique
  on public.clients (ghl_contact_id)
  where ghl_contact_id is not null;

-- >>> 20261114000002_portal_settings.sql
-- Portal settings chosen by an admin in the portal (for now: the SharePoint location of the
-- client folders, picked on the Connect SharePoint page). Server-side only: RLS on, no
-- policies, no grants to anon or authenticated. Values are IDs and names, never secrets.

create table public.portal_settings (
  key text primary key check (key ~ '^[a-z][a-z_]{0,59}$'),
  value text not null check (char_length(value) <= 2000),
  updated_by uuid references public.admins (id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.portal_settings enable row level security;
revoke all on public.portal_settings from anon, authenticated;
grant all on public.portal_settings to service_role;

-- >>> 20261117000001_client_users.sql
-- Approved users per client, and fully signed-in sessions.
--
-- 1. client_users: everyone allowed to sign in for a client (the owner, an office manager,
--    a spouse). Each user signs in on their own (Google, Microsoft, a passkey, or password
--    plus an authenticator app) and sees everything for that client. One `primary` per
--    client: the main contact, who can add and remove the others. An email belongs to at
--    most one client.
-- 2. private.full_sessions: the Supabase sessions the portal has approved after a full
--    sign-in. A session started with only an emailed code (first-time setup or recovery) or
--    with only a password is NOT approved, so its token reads nothing, even straight from
--    the database API.
-- 3. uploads.uploaded_by: which approved user sent each file.
--
-- clients.auth_user_id is no longer used for access (kept for history; new clients leave
-- it empty).

create table public.client_users (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  email text not null check (email = lower(btrim(email)) and length(email) between 3 and 254),
  first_name text not null default '' check (length(first_name) <= 100),
  last_name text not null default '' check (length(last_name) <= 100),
  role text not null default 'member' check (role in ('primary', 'member')),
  status text not null default 'invited' check (status in ('invited', 'active', 'removed')),
  auth_user_id uuid references auth.users (id) on delete set null,
  password_set_at timestamptz,
  invited_at timestamptz,
  last_login_at timestamptz,
  last_login_method text check (
    last_login_method in ('google', 'microsoft', 'passkey', 'password')
  ),
  added_by_admin uuid references public.admins (id) on delete set null,
  added_by_user uuid references public.client_users (id) on delete set null,
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index client_users_email_current on public.client_users (email)
  where status <> 'removed';
create unique index client_users_auth_user_current on public.client_users (auth_user_id)
  where status <> 'removed' and auth_user_id is not null;
create unique index client_users_one_primary on public.client_users (client_id)
  where role = 'primary' and status <> 'removed';
create index client_users_client on public.client_users (client_id);

create trigger client_users_set_updated_at
  before update on public.client_users
  for each row execute function private.set_updated_at();

-- Existing clients: their own sign-in becomes the primary approved user.
insert into public.client_users (
  client_id, email, first_name, last_name, role, status, auth_user_id, invited_at, last_login_at
)
select c.id, lower(btrim(c.email)), c.first_name, c.last_name, 'primary',
       case when c.status = 'invited' then 'invited' else 'active' end,
       c.auth_user_id, c.invited_at, c.last_login_at
from public.clients c
where not exists (select 1 from public.client_users u where u.client_id = c.id);

alter table public.uploads
  add column uploaded_by uuid references public.client_users (id) on delete set null;

-- Sessions the portal approved after a full sign-in. Lives in the unexposed `private`
-- schema; only the functions below touch it.
create table private.full_sessions (
  session_id uuid primary key,
  auth_user_id uuid not null,
  method text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index full_sessions_expiry on private.full_sessions (expires_at);
alter table private.full_sessions enable row level security;

-- Called by the portal server (service role) right after a full sign-in.
create or replace function public.portal_approve_session(
  p_session_id uuid,
  p_auth_user_id uuid,
  p_method text,
  p_ttl_seconds integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_ttl_seconds < 60 or p_ttl_seconds > 86400 then
    raise exception 'invalid session lifetime';
  end if;
  insert into private.full_sessions (session_id, auth_user_id, method, expires_at)
  values (p_session_id, p_auth_user_id, p_method, now() + make_interval(secs => p_ttl_seconds))
  on conflict (session_id) do update
    set auth_user_id = excluded.auth_user_id,
        method = excluded.method,
        expires_at = excluded.expires_at;
  delete from private.full_sessions where expires_at < now() - interval '1 day';
end;
$$;

create or replace function public.portal_revoke_session(p_session_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.full_sessions where session_id = p_session_id;
$$;

revoke all on function public.portal_approve_session(uuid, uuid, text, integer) from public, anon, authenticated;
revoke all on function public.portal_revoke_session(uuid) from public, anon, authenticated;
grant execute on function public.portal_approve_session(uuid, uuid, text, integer) to service_role;
grant execute on function public.portal_revoke_session(uuid) to service_role;

-- RLS helper, redefined: the client of the signed-in approved user, and only when this
-- exact session was approved after a full sign-in.
create or replace function private.current_client_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.client_id
  from public.client_users u
  join public.clients c on c.id = u.client_id
  where u.auth_user_id = auth.uid()
    and u.status <> 'removed'
    and c.status <> 'archived'
    and exists (
      select 1
      from private.full_sessions s
      where s.session_id = nullif(auth.jwt() ->> 'session_id', '')::uuid
        and s.auth_user_id = auth.uid()
        and s.expires_at > now()
    )
  limit 1;
$$;

drop policy if exists clients_select_own on public.clients;
create policy clients_select_own on public.clients
  for select to authenticated
  using (id = (select private.current_client_id()));

alter table public.client_users enable row level security;
revoke all on public.client_users from anon, authenticated;
grant all on public.client_users to service_role;

-- Approved users of a client can see who else can sign in for it (names, emails, roles).
grant select (id, client_id, email, first_name, last_name, role, status, last_login_at)
  on public.client_users to authenticated;
create policy client_users_select_same_client on public.client_users
  for select to authenticated
  using (client_id = (select private.current_client_id()) and status <> 'removed');

-- >>> 20261117000002_document_front_back.sql
-- Document types can ask for the front and back of a card (a driver's license, an insurance
-- card). When the setting is on, the portal adds "(front and back)" to the name clients see,
-- tells them to send both sides, and Scan document asks for the front, then the back. When it
-- is off, the portal never mentions front and back.
alter table public.document_types
  add column requires_front_back boolean not null default false;

grant select (requires_front_back) on public.document_types to authenticated;

-- The starting Driver's License type said "front and back" in its name and instructions. That
-- wording now comes from the setting, so it keeps asking for both sides (Aleida can turn it
-- off) and the text stops repeating it. Only the original wording is changed; a name or
-- instructions Aleida has edited stay as she wrote them.
update public.document_types
set requires_front_back = true
where name = 'Driver''s License (front and back)';

update public.document_types
set name = 'Driver''s License'
where name = 'Driver''s License (front and back)'
  and not exists (select 1 from public.document_types where name = 'Driver''s License');

update public.document_types
set description = 'A clear picture of your current driver''s license or state ID.'
where description = 'A clear picture of the front and back of your current driver''s license or state ID. Use "Scan document" to capture both sides as one file.';

-- >>> 20261214000001_forms.sql
-- Forms (December 14, 2026): fill-in-the-blank requests Aleida builds in admin, such as the
-- Dependent Card and the Check Register.
--
-- A form is a document type with kind = 'form'. It reuses requests, bundles, the naming
-- template, the target subfolder, statuses, emails, the audit log and the upload path: the
-- client's browser turns the answers into a PDF and sends it straight to the client's folder
-- like any other file. Social Security numbers and fields marked Protected never reach the
-- database. Written to be safe to run more than once (see supabase/update-2026-12-14-forms.sql).

-- Uploads made by submitting a form.
alter type public.capture_method add value if not exists 'form';

-- A document type is a file upload (as before) or a form with its questions.
alter table public.document_types
  add column if not exists kind text not null default 'upload',
  add column if not exists form_schema jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'document_types_kind_check') then
    alter table public.document_types
      add constraint document_types_kind_check check (kind in ('upload', 'form'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'document_types_form_schema_matches_kind'
  ) then
    alter table public.document_types
      add constraint document_types_form_schema_matches_kind
      check ((kind = 'form') = (form_schema is not null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_types_form_schema_size') then
    alter table public.document_types
      add constraint document_types_form_schema_size
      check (form_schema is null
             or (jsonb_typeof(form_schema) = 'object'
                 and octet_length(form_schema::text) <= 65536));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'document_types_form_is_pdf') then
    alter table public.document_types
      add constraint document_types_form_is_pdf
      check (kind <> 'form'
             or (accepted_mime = '{application/pdf}' and not requires_front_back));
  end if;
end
$$;

-- Clients see the questions of forms they were asked to fill in (row level security on
-- document_types already limits them to the types their own requests use).
grant select (kind, form_schema) on public.document_types to authenticated;

-- Rows Quail Hollow fills in before sending a form (for example check number, date and
-- amount). Deliberately NOT granted to clients: the portal reads it on the server after
-- checking that the request belongs to the signed-in client.
alter table public.document_requests add column if not exists form_prefill jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'document_requests_form_prefill_check'
  ) then
    alter table public.document_requests
      add constraint document_requests_form_prefill_check
      check (form_prefill is null
             or (jsonb_typeof(form_prefill) = 'object'
                 and octet_length(form_prefill::text) <= 262144));
  end if;
end
$$;

-- Answers saved while a client fills in a form, so they can finish later. Never Social
-- Security numbers or fields marked Protected: the browser and the server both remove those
-- before saving. Server only (no client access); removed when the request is accepted or
-- cancelled.
create table if not exists public.form_drafts (
  request_id uuid primary key references public.document_requests (id) on delete cascade,
  client_id uuid not null references public.clients (id) on delete cascade,
  data jsonb not null default '{}'::jsonb
    constraint form_drafts_data_check
    check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 262144),
  updated_by uuid references public.client_users (id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.form_drafts enable row level security;
revoke all on public.form_drafts from anon, authenticated;
grant all on public.form_drafts to service_role;

-- Starter forms. The JSON is generated from STARTER_FORMS in src/lib/forms/schema.ts by
-- scripts/form-seeds.ts (a unit test checks they match). Aleida can edit both in admin.
--
-- Check Register: if Aleida already added an upload-type "Check Register" (or "Check
-- Registers" / "Check Roster") that has never been requested, that type becomes the form and
-- keeps its name, file name and folder. Otherwise the starter form is added, unless a type
-- with its name already exists.
update public.document_types dt
set kind = 'form',
    form_schema = $check_register${
  "version": 1,
  "fields": [
    {
      "id": "intro",
      "type": "info",
      "label": "Tell us about these checks",
      "help": "For each check, enter who it was paid to and what it was for."
    },
    {
      "id": "checks",
      "type": "table",
      "label": "Checks",
      "columns": [
        {
          "id": "check_number",
          "label": "Check #",
          "type": "text",
          "source": "office",
          "required": true
        },
        {
          "id": "date",
          "label": "Date",
          "type": "date",
          "source": "office",
          "required": true
        },
        {
          "id": "amount",
          "label": "Amount",
          "type": "currency",
          "source": "office",
          "required": true
        },
        {
          "id": "paid_to",
          "label": "Paid to",
          "type": "text",
          "source": "client",
          "required": true
        },
        {
          "id": "purpose",
          "label": "What it was for",
          "type": "text",
          "source": "client",
          "required": true
        }
      ]
    }
  ]
}$check_register$::jsonb,
    accepted_mime = '{application/pdf}',
    max_mb = 20,
    requires_front_back = false
where dt.id = (
    select c.id
    from public.document_types c
    where c.kind = 'upload'
      and lower(btrim(c.name)) in ('check register', 'check registers', 'check roster')
      and not exists (select 1 from public.document_requests r where r.document_type_id = c.id)
    order by c.created_at
    limit 1
  )
  and not exists (
    select 1
    from public.document_types f
    where f.kind = 'form' and lower(btrim(f.name)) in ('check register', 'check registers', 'check roster')
  );

insert into public.document_types
  (name, description, slug_for_filename, target_subfolder, accepted_mime, max_mb,
   requires_year, sort_order, kind, form_schema)
select 'Check Register',
       'Tell us who each check was paid to and what it was for.',
       'CheckRegister', 'Bookkeeping', '{application/pdf}', 20, false, 210, 'form',
       $check_register${
  "version": 1,
  "fields": [
    {
      "id": "intro",
      "type": "info",
      "label": "Tell us about these checks",
      "help": "For each check, enter who it was paid to and what it was for."
    },
    {
      "id": "checks",
      "type": "table",
      "label": "Checks",
      "columns": [
        {
          "id": "check_number",
          "label": "Check #",
          "type": "text",
          "source": "office",
          "required": true
        },
        {
          "id": "date",
          "label": "Date",
          "type": "date",
          "source": "office",
          "required": true
        },
        {
          "id": "amount",
          "label": "Amount",
          "type": "currency",
          "source": "office",
          "required": true
        },
        {
          "id": "paid_to",
          "label": "Paid to",
          "type": "text",
          "source": "client",
          "required": true
        },
        {
          "id": "purpose",
          "label": "What it was for",
          "type": "text",
          "source": "client",
          "required": true
        }
      ]
    }
  ]
}$check_register$::jsonb
where not exists (
    select 1
    from public.document_types f
    where f.kind = 'form' and lower(btrim(f.name)) in ('check register', 'check registers', 'check roster')
  )
on conflict (name) do nothing;

insert into public.document_types
  (name, description, slug_for_filename, target_subfolder, accepted_mime, max_mb,
   requires_year, sort_order, kind, form_schema)
values
  ('Dependent Card',
   'Legal name, date of birth and Social Security number for each dependent you claim.',
   'Dependents', 'Dependents', '{application/pdf}', 20, true, 200, 'form',
   $dependents${
  "version": 1,
  "fields": [
    {
      "id": "intro",
      "type": "info",
      "label": "Your dependents",
      "help": "Add one card for each dependent. Use each legal name exactly as it appears on their Social Security card."
    },
    {
      "id": "dependents",
      "type": "group",
      "label": "Dependents",
      "repeat": true,
      "itemLabel": "Dependent",
      "min": 1,
      "max": 15,
      "fields": [
        {
          "id": "first_name",
          "type": "text",
          "label": "Legal first name",
          "required": true
        },
        {
          "id": "middle_name",
          "type": "text",
          "label": "Legal middle name"
        },
        {
          "id": "last_name",
          "type": "text",
          "label": "Legal last name",
          "required": true
        },
        {
          "id": "date_of_birth",
          "type": "date",
          "label": "Date of birth",
          "required": true
        },
        {
          "id": "ssn",
          "type": "ssn",
          "label": "Social Security number",
          "required": true
        },
        {
          "id": "relationship",
          "type": "select",
          "label": "Relationship to you",
          "options": [
            "Son",
            "Daughter",
            "Stepchild",
            "Foster child",
            "Grandchild",
            "Brother or sister",
            "Niece or nephew",
            "Parent",
            "Other relative",
            "Other"
          ]
        }
      ]
    },
    {
      "id": "certify",
      "type": "certify",
      "label": "The information above is true and complete to the best of my knowledge.",
      "required": true
    }
  ]
}$dependents$::jsonb)
on conflict (name) do nothing;

-- >>> 20261215000001_business_accounts.sql
-- Businesses as their own accounts, and people who can see several accounts.
--
-- 1. clients.kind: 'individual' (a person or a married couple, as before) or 'business'.
--    A business has its own name, its own SharePoint folder, its own requests and its own
--    uploads. It is usually filed under an individual client (parent_client_id), so the
--    office sees a family and its businesses together. The parent link is for the office
--    only: it gives nobody access.
-- 2. client_users now means "who can see which account". The same person (same email, same
--    sign-in) may have a row on several accounts: an owner on the household and on each of
--    their businesses, a spouse on two of them, a business partner on one business only.
--    Each row is that person's access to one account. All current rows for one person
--    share one sign-in; this is checked when each change commits.
-- 3. Row level security: a fully signed-in person reads every account they have a current
--    row on (and its requests, uploads and people), and nothing else.
--
-- Safe to run more than once.

-- ---------------------------------------------------------------------------
-- clients: kind, business name, parent
-- ---------------------------------------------------------------------------
alter table public.clients
  add column if not exists kind text not null default 'individual',
  add column if not exists business_name text,
  add column if not exists parent_client_id uuid references public.clients (id) on delete set null;

alter table public.clients drop constraint if exists clients_kind_check;
alter table public.clients
  add constraint clients_kind_check check (kind in ('individual', 'business'));

alter table public.clients drop constraint if exists clients_business_name_check;
alter table public.clients
  add constraint clients_business_name_check check (
    (kind = 'business' and business_name is not null
      and char_length(btrim(business_name)) between 1 and 120)
    or (kind = 'individual' and business_name is null)
  );

alter table public.clients drop constraint if exists clients_parent_check;
alter table public.clients
  add constraint clients_parent_check check (
    parent_client_id is null or (kind = 'business' and parent_client_id <> id)
  );

-- One individual client per email. Businesses use their main contact's email, so several
-- businesses (and the owner's own record) may share one.
alter table public.clients drop constraint if exists clients_email_key;
create unique index if not exists clients_email_individual
  on public.clients (email)
  where kind = 'individual';
create index if not exists clients_email on public.clients (email);
create index if not exists clients_parent
  on public.clients (parent_client_id)
  where parent_client_id is not null;

-- A business is filed under an individual, and an account never changes kind.
create or replace function private.clients_check_kind()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.kind <> old.kind then
    raise exception 'A client cannot change between individual and business.'
      using errcode = '23514';
  end if;
  if new.parent_client_id is not null and not exists (
    select 1 from public.clients p
    where p.id = new.parent_client_id and p.kind = 'individual'
  ) then
    raise exception 'A business can only be filed under an individual client.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists clients_check_kind on public.clients;
create trigger clients_check_kind
  before insert or update of kind, parent_client_id on public.clients
  for each row execute function private.clients_check_kind();

-- ---------------------------------------------------------------------------
-- client_users: one row per person per account
-- ---------------------------------------------------------------------------
drop index if exists public.client_users_email_current;
drop index if exists public.client_users_auth_user_current;
create unique index if not exists client_users_account_email_current
  on public.client_users (client_id, email)
  where status <> 'removed';
create unique index if not exists client_users_account_auth_user_current
  on public.client_users (client_id, auth_user_id)
  where status <> 'removed' and auth_user_id is not null;
create index if not exists client_users_email
  on public.client_users (email)
  where status <> 'removed';
create index if not exists client_users_auth_user
  on public.client_users (auth_user_id)
  where status <> 'removed';

-- All current rows for one email share one sign-in, and a sign-in belongs to one email.
-- Deferred to commit, so one statement can move every row of a person to a new sign-in.
create or replace function private.client_users_same_sign_in()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'removed' then
    return null;
  end if;
  if exists (
    select 1 from public.client_users o
    where o.email = new.email
      and o.status <> 'removed'
      and o.id <> new.id
      and o.auth_user_id is distinct from new.auth_user_id
  ) then
    raise exception 'Every account of one person must use the same sign-in.'
      using errcode = '23514';
  end if;
  if new.auth_user_id is not null and exists (
    select 1 from public.client_users o
    where o.auth_user_id = new.auth_user_id
      and o.status <> 'removed'
      and o.email <> new.email
  ) then
    raise exception 'A sign-in belongs to one email address.'
      using errcode = '23514';
  end if;
  return null;
end;
$$;

drop trigger if exists client_users_same_sign_in on public.client_users;
create constraint trigger client_users_same_sign_in
  after insert or update of email, auth_user_id, status on public.client_users
  deferrable initially deferred
  for each row execute function private.client_users_same_sign_in();

-- ---------------------------------------------------------------------------
-- Row level security: every account the signed-in person can see
-- ---------------------------------------------------------------------------
-- The accounts of the signed-in person, and only when this exact session was approved
-- after a full sign-in. Empty otherwise.
create or replace function private.current_client_ids()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(distinct u.client_id), '{}'::uuid[])
  from public.client_users u
  join public.clients c on c.id = u.client_id
  where u.auth_user_id = auth.uid()
    and u.status <> 'removed'
    and c.status <> 'archived'
    and exists (
      select 1
      from private.full_sessions s
      where s.session_id = nullif(auth.jwt() ->> 'session_id', '')::uuid
        and s.auth_user_id = auth.uid()
        and s.expires_at > now()
    );
$$;

revoke all on function private.current_client_ids() from public;
grant execute on function private.current_client_ids() to authenticated;

drop policy if exists clients_select_own on public.clients;
create policy clients_select_own on public.clients
  for select to authenticated
  using (id = any ((select private.current_client_ids())::uuid[]));

drop policy if exists document_requests_select_own on public.document_requests;
create policy document_requests_select_own on public.document_requests
  for select to authenticated
  using (client_id = any ((select private.current_client_ids())::uuid[]));

drop policy if exists uploads_select_own on public.uploads;
create policy uploads_select_own on public.uploads
  for select to authenticated
  using (client_id = any ((select private.current_client_ids())::uuid[]));

drop policy if exists document_types_select_requested on public.document_types;
create policy document_types_select_requested on public.document_types
  for select to authenticated
  using (
    exists (
      select 1
      from public.document_requests r
      where r.document_type_id = document_types.id
        and r.client_id = any ((select private.current_client_ids())::uuid[])
    )
  );

drop policy if exists client_users_select_same_client on public.client_users;
create policy client_users_select_same_client on public.client_users
  for select to authenticated
  using (client_id = any ((select private.current_client_ids())::uuid[]) and status <> 'removed');

-- The old single-account helper is no longer used by any policy.
drop function if exists private.current_client_id();

-- Clients see which accounts they can switch between (names only; never the parent link
-- or any SharePoint location).
grant select (kind, business_name) on public.clients to authenticated;

-- >>> 20261216000001_recurring_requests.sql
-- Repeating document requests (for example a payroll form every week, every 2 weeks, twice
-- a month or every month).
--
-- 1. request_schedules: one row per repeating request the office sets up for one account
--    (a person's household or a business), each with its own timing. Only the server
--    (service role) reads or writes it. Clients never see schedules, only the requests they
--    produce. An account may have several for the same document; they are numbered (seq).
-- 2. document_requests gains the period a repeating request covers (period_start,
--    period_end), its number when the account has several (series), and the schedule that
--    made it. There is one request per schedule and period, so the daily job can safely run
--    twice.
-- 3. Short file names: document types on a default file name move to one that names a
--    repeating request by its period instead of the day it was sent. Other requests keep
--    the same names as before.
--
-- Safe to run more than once.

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

-- >>> 20261223000001_business_bank_statements.sql
-- Business bank statements get their own document type and folder.
--
-- "Bank Statement" filed into Individual/Income Documents/{year}, so business statements sent
-- to it landed in the owner's personal folder. Now:
-- 1. "Business Bank Statement" (new) files into Businesses/{business}/Bank Statements/{year}.
--    On a business account that is Bank Statements/{year} inside the business's own folder;
--    on a person's account the request asks which business, as other business documents do.
-- 2. "Bank Statement" is renamed "Personal Bank Statement" (same folder), if it was not renamed
--    by hand.
-- 3. The "New business client" bundle asks for the business type instead.
-- 4. Open requests and active repeating requests on business accounts that still use the
--    personal type move to the business type. Requests already uploaded or accepted, and
--    files already in SharePoint, are not touched.
--
-- Safe to run more than once.

insert into public.document_types
  (name, description, slug_for_filename, target_subfolder, accepted_mime, max_mb, requires_year, sort_order)
select
  'Business Bank Statement',
  'Statements for the business''s bank accounts for the period requested. Download the PDF from your bank''s website if you can.',
  'BusinessBankStatement',
  'Businesses/{business}/Bank Statements/{year}',
  coalesce(
    (select accepted_mime from public.document_types where slug_for_filename = 'BankStatement' limit 1),
    '{application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp}'
  ),
  coalesce((select max_mb from public.document_types where slug_for_filename = 'BankStatement' limit 1), 60),
  true,
  75
where not exists (
  select 1 from public.document_types
  where slug_for_filename = 'BusinessBankStatement' or name = 'Business Bank Statement'
);

update public.document_types
set name = 'Personal Bank Statement',
    description = 'Statements for your personal bank accounts for the period requested. Download the PDF from your bank''s website if you can. Business accounts are asked for separately.'
where slug_for_filename = 'BankStatement'
  and name = 'Bank Statement'
  and not exists (select 1 from public.document_types where name = 'Personal Bank Statement');

-- The business bundle asks for business statements.
insert into public.request_bundle_items (bundle_id, document_type_id, sort_order)
select b.id, t.id, t.sort_order
from public.request_bundles b
join public.document_types t on t.slug_for_filename = 'BusinessBankStatement'
where b.name = 'New business client'
on conflict do nothing;

delete from public.request_bundle_items i
using public.request_bundles b, public.document_types t
where i.bundle_id = b.id
  and i.document_type_id = t.id
  and b.name = 'New business client'
  and t.slug_for_filename = 'BankStatement';

-- Open requests on business accounts move to the business type.
update public.document_requests r
set document_type_id = biz.id
from public.document_types personal, public.document_types biz, public.clients c
where personal.slug_for_filename = 'BankStatement'
  and biz.slug_for_filename = 'BusinessBankStatement'
  and r.document_type_id = personal.id
  and r.client_id = c.id
  and c.kind = 'business'
  and r.status in ('requested', 'redo');

-- Active repeating requests on business accounts too (unless that numbered slot is taken).
update public.request_schedules s
set document_type_id = biz.id
from public.document_types personal, public.document_types biz, public.clients c
where personal.slug_for_filename = 'BankStatement'
  and biz.slug_for_filename = 'BusinessBankStatement'
  and s.document_type_id = personal.id
  and s.client_id = c.id
  and c.kind = 'business'
  and s.active
  and not exists (
    select 1 from public.request_schedules o
    where o.client_id = s.client_id and o.document_type_id = biz.id and o.seq = s.seq
  );
