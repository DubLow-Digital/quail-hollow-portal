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
