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
