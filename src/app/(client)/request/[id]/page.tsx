import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { accountFor, requireClient } from '@/lib/auth/client';
import { serviceSupabase } from '@/lib/supabase/admin';
import { UUID_RE } from '@/lib/actions';
import { REQUEST_STATUS, formatDate, formatDateTime } from '@/lib/status';
import { Alert, Badge } from '@/components/ui';
import { UploadPanel } from '@/components/client/upload-panel';
import { OFFICE_PHONE, OFFICE_PHONE_HREF } from '@/components/client/brand';
import { documentLabel } from '@/lib/requests/document-label';
import { PhoneHandoff } from '@/components/client/phone-handoff';
import { FormFiller } from '@/components/forms/form-filler';
import {
  cleanPrefill,
  initialValues,
  isProtected,
  listedRowCounts,
  mergeDraft,
  parseFormSchema,
} from '@/lib/forms/schema';

export const metadata = { title: 'Send a document' };

export default async function RequestPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ file?: string }>;
}) {
  const { id } = await params;
  const { file: fileNotice } = await searchParams;
  if (!UUID_RE.test(id)) notFound();
  const ctx = await requireClient({ allowPhone: true });
  const { supabase, phoneRequestId } = ctx;
  // A phone from a "continue on your phone" code may open its own item only.
  if (phoneRequestId && phoneRequestId !== id) redirect(`/request/${phoneRequestId}`);
  const onPhone = Boolean(phoneRequestId);

  // Row level security returns nothing if this request belongs to someone else.
  const { data: req } = await supabase
    .from('document_requests')
    .select(
      'id, client_id, status, tax_year, business_name, note_to_client, redo_note, due_date, document_types(name, description, accepted_mime, max_mb, requires_front_back, kind, form_schema), uploads(id, final_filename, status, uploaded_at)',
    )
    .eq('id', id)
    .maybeSingle();
  if (!req || !req.document_types) notFound();
  // The account this request belongs to (one of the person's own, or row level security
  // would not have returned it).
  const account = accountFor(ctx, req.client_id);
  if (!account) notFound();
  const listHref = `/?account=${account.id}`;
  const isBusiness = account.kind === 'business';

  const { data: folder } = await serviceSupabase()
    .from('clients')
    .select('sharepoint_folder_id')
    .eq('id', account.id)
    .maybeSingle();
  const ready = Boolean(folder?.sharepoint_folder_id);

  const type = req.document_types;
  const title = `${documentLabel(type)}${req.tax_year ? ` (${req.tax_year})` : ''}`;
  const sent = req.uploads
    .filter((u) => u.status === 'complete')
    .sort((a, b) => (b.uploaded_at ?? '').localeCompare(a.uploaded_at ?? ''));
  const status = REQUEST_STATUS[req.status];

  // A form: the client fills in questions and the browser sends the answers as a PDF.
  const isForm = type.kind === 'form';
  const parsedForm = isForm ? parseFormSchema(type.form_schema) : null;
  const form = parsedForm?.ok ? parsedForm.schema : null;
  const formOpen =
    isForm && ready && !onPhone && (req.status === 'requested' || req.status === 'redo');
  let formStart: {
    initial: ReturnType<typeof initialValues>;
    listed: Record<string, number>;
    savedAt: string | null;
  } | null = null;
  if (form && formOpen) {
    // The office's rows and the saved draft are not readable by clients directly; they are
    // read here only after row level security returned this request for this client.
    const db = serviceSupabase();
    const [{ data: extra }, { data: draft }] = await Promise.all([
      db
        .from('document_requests')
        .select('form_prefill')
        .eq('id', req.id)
        .eq('client_id', account.id)
        .maybeSingle(),
      db
        .from('form_drafts')
        .select('data, updated_at')
        .eq('request_id', req.id)
        .eq('client_id', account.id)
        .maybeSingle(),
    ]);
    const prefill = cleanPrefill(form, extra?.form_prefill ?? null);
    const listed = listedRowCounts(prefill);
    formStart = {
      initial: mergeDraft(form, initialValues(form, prefill), draft?.data ?? null, listed),
      listed,
      savedAt: draft?.updated_at ?? null,
    };
  }
  const reenterSsn =
    form?.fields.some((f) => (f.type === 'group' ? f.fields.some(isProtected) : isProtected(f))) ??
    false;
  const lastSent = sent[0]?.uploaded_at ?? null;

  return (
    <div className="space-y-5">
      {onPhone ? (
        <p className="rounded-xl bg-brand-50 px-3 py-2 text-sm text-brand-900">
          You are signed in on this phone to send this item only.
        </p>
      ) : (
        <Link
          href={listHref}
          className="inline-flex min-h-11 items-center text-sm font-medium text-brand-700"
        >
          ← Back to my list
        </Link>
      )}
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <h1 className="font-serif text-2xl font-semibold text-brand-900">{title}</h1>
          <Badge tone={status.tone}>{status.client}</Badge>
        </div>
        {isBusiness || ctx.accounts.length > 1 ? (
          <p className="text-neutral-700">For {account.name}</p>
        ) : null}
        {req.business_name && req.business_name !== account.name ? (
          <p className="text-neutral-700">For {req.business_name}</p>
        ) : null}
        {req.due_date ? (
          <p className="text-sm text-neutral-600">Due {formatDate(req.due_date)}</p>
        ) : null}
        {type.description ? <p className="text-neutral-700">{type.description}</p> : null}
        {type.requires_front_back ? (
          <p className="font-medium text-brand-900">
            Please send both sides, the front and the back.
            {type.accepted_mime.includes('application/pdf')
              ? ' Scan document captures them together as one file.'
              : ''}
          </p>
        ) : null}
        {req.note_to_client ? (
          <div className="rounded-xl bg-brand-50 p-3 text-sm text-brand-900">
            <p className="font-medium">Note from Quail Hollow</p>
            <p className="mt-1">{req.note_to_client}</p>
          </div>
        ) : null}
        {req.status === 'redo' && req.redo_note ? (
          <Alert
            tone="warning"
            title={isForm ? 'Please check this form and submit it again' : 'Please send this again'}
          >
            {req.redo_note}
            {isForm && reenterSsn ? (
              <p className="mt-1">
                For your security, Social Security numbers and protected answers need to be entered
                again.
              </p>
            ) : null}
          </Alert>
        ) : null}
      </div>

      {req.status === 'accepted' ? (
        <Alert tone="success" title="Complete">
          We have everything we need for this item. Thank you!
        </Alert>
      ) : isForm && req.status === 'uploaded' ? (
        <Alert tone="success" title={`Submitted${lastSent ? ` ${formatDateTime(lastSent)}` : ''}`}>
          We received your form. It is locked now; if anything needs to change, we will reopen it
          for you.
        </Alert>
      ) : !ready ? (
        <Alert tone="warning" title="Almost ready">
          We are still setting up your secure folder. Please check back soon, or call{' '}
          <a href={OFFICE_PHONE_HREF} className="font-medium underline">
            {OFFICE_PHONE}
          </a>
          .
        </Alert>
      ) : isForm && onPhone ? (
        <Alert tone="neutral" title="Please fill in this form on your computer">
          Forms are filled in where you signed in, not from a phone code.
        </Alert>
      ) : isForm ? (
        form && formStart ? (
          <FormFiller
            mode="client"
            requestId={req.id}
            schema={form}
            initial={formStart.initial}
            listed={formStart.listed}
            savedAt={formStart.savedAt}
            title={type.name}
            clientName={isBusiness ? account.name : `${account.first_name} ${account.last_name}`}
            businessName={isBusiness ? null : req.business_name}
            taxYear={req.tax_year}
            submittedBy={`${ctx.person.first_name} ${ctx.person.last_name}`.trim()}
          />
        ) : (
          <Alert tone="warning" title="This form is being updated">
            Please check back soon, or call{' '}
            <a href={OFFICE_PHONE_HREF} className="font-medium underline">
              {OFFICE_PHONE}
            </a>
            .
          </Alert>
        )
      ) : (
        <>
          <UploadPanel
            requestId={req.id}
            documentName={type.name}
            acceptedMime={type.accepted_mime}
            maxMb={type.max_mb}
            requiresFrontBack={type.requires_front_back}
            onPhone={onPhone}
            listHref={listHref}
          />
          {onPhone ? null : <PhoneHandoff requestId={req.id} sentCount={sent.length} />}
        </>
      )}

      {fileNotice === 'unavailable' ? (
        <Alert tone="warning" title="We could not open that file right now">
          Please try again in a minute, or call{' '}
          <a href={OFFICE_PHONE_HREF} className="font-medium underline">
            {OFFICE_PHONE}
          </a>
          .
        </Alert>
      ) : null}

      {sent.length ? (
        <section aria-labelledby="sent-heading" className="space-y-2">
          <h2
            id="sent-heading"
            className="text-sm font-semibold tracking-wide text-neutral-600 uppercase"
          >
            You have sent
          </h2>
          <ul className="space-y-1 text-sm">
            {sent.map((u) => (
              <li
                key={u.id}
                className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 ring-1 ring-black/5"
              >
                <span className="min-w-0">
                  <span className="block truncate">{u.final_filename}</span>
                  <span className="block text-neutral-500">{formatDateTime(u.uploaded_at)}</span>
                </span>
                {onPhone ? null : (
                  <a
                    href={`/api/uploads/${u.id}/view`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 shrink-0 items-center rounded-lg px-3 font-medium text-brand-700 underline"
                    aria-label={`View ${u.final_filename}`}
                  >
                    View
                  </a>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
