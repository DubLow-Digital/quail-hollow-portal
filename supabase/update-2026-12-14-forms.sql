-- One-time database update for December 14, 2026 (forms: Dependent Card and Check Register).
-- Paste into the Supabase SQL editor and run once BEFORE merging the forms pull request. Safe
-- to run more than once. Same as supabase/migrations/20261214000001_forms.sql, plus a short
-- report at the end showing the forms and any check-register document types.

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

-- Report: the forms, and whether an existing check-register upload type was converted (kind
-- = form) or kept because it had already been requested (kind = upload, times_requested > 0).
select t.name,
       t.kind,
       t.slug_for_filename,
       t.target_subfolder,
       (select count(*) from public.document_requests r where r.document_type_id = t.id)
         as times_requested
from public.document_types t
where t.kind = 'form' or lower(btrim(t.name)) in ('check register', 'check registers', 'check roster')
order by t.sort_order, t.name;
