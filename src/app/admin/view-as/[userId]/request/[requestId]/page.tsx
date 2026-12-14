import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireAdmin } from '@/lib/auth/admin';
import { audit } from '@/lib/audit';
import { requestMeta } from '@/lib/request-meta';
import { serviceSupabase } from '@/lib/supabase/admin';
import { UUID_RE } from '@/lib/actions';
import { viewAsPerson } from '@/lib/clients/view-as';
import { REQUEST_STATUS, formatDate, formatDateTime } from '@/lib/status';
import { documentLabel } from '@/lib/requests/document-label';
import { Alert, Badge } from '@/components/ui';
import { FormFiller } from '@/components/forms/form-filler';
import { cleanPrefill, initialValues, listedRowCounts, parseFormSchema } from '@/lib/forms/schema';

/**
 * One request as this person sees it, read only: the details and what they have sent, but
 * none of the upload controls. A form shows as a preview with the office's rows and blank
 * answers; the person's own unsent draft is not shown.
 */
export default async function ViewAsRequestPage({
  params,
}: {
  params: Promise<{ userId: string; requestId: string }>;
}) {
  const admin = await requireAdmin();
  const { userId, requestId } = await params;
  if (!UUID_RE.test(requestId)) notFound();
  const person = await viewAsPerson(userId);
  if (!person) notFound();

  const db = serviceSupabase();
  // Only a request on one of the accounts this person can see.
  const { data: req } = await db
    .from('document_requests')
    .select(
      'id, client_id, status, tax_year, business_name, note_to_client, redo_note, due_date, form_prefill, document_types(name, description, accepted_mime, requires_front_back, kind, form_schema), uploads(id, final_filename, status, uploaded_at)',
    )
    .eq('id', requestId)
    .in(
      'client_id',
      person.accounts.map((a) => a.id),
    )
    .maybeSingle();
  if (!req || !req.document_types) notFound();
  const account = person.accounts.find((a) => a.id === req.client_id);
  if (!account) notFound();

  const { data: folder } = await db
    .from('clients')
    .select('sharepoint_folder_id')
    .eq('id', account.id)
    .maybeSingle();
  const ready = Boolean(folder?.sharepoint_folder_id);

  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: 'admin.viewed_as',
    targetType: 'client_user',
    targetId: person.userId,
    metadata: { client: account.id, request: req.id },
    meta: await requestMeta(),
  });

  const type = req.document_types;
  const isBusiness = account.kind === 'business';
  const title = `${documentLabel(type)}${req.tax_year ? ` (${req.tax_year})` : ''}`;
  const status = REQUEST_STATUS[req.status];
  const sent = req.uploads
    .filter((u) => u.status === 'complete')
    .sort((a, b) => (b.uploaded_at ?? '').localeCompare(a.uploaded_at ?? ''));
  const isForm = type.kind === 'form';
  const parsedForm = isForm ? parseFormSchema(type.form_schema) : null;
  const form = parsedForm?.ok ? parsedForm.schema : null;
  const open = req.status === 'requested' || req.status === 'redo';
  const prefill = form ? cleanPrefill(form, req.form_prefill ?? null) : null;
  const listed = form && prefill ? listedRowCounts(prefill) : {};

  return (
    <div className="space-y-5">
      <Link
        href={`/admin/view-as/${person.userId}?account=${account.id}`}
        className="inline-flex min-h-11 items-center text-sm font-medium text-brand-700"
      >
        ← Back to my list
      </Link>
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <h1 className="font-serif text-2xl font-semibold text-brand-900">{title}</h1>
          <Badge tone={status.tone}>{status.client}</Badge>
        </div>
        {isBusiness || person.accounts.length > 1 ? (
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
          </Alert>
        ) : null}
      </div>

      {req.status === 'accepted' ? (
        <Alert tone="success" title="Complete">
          We have everything we need for this item. Thank you!
        </Alert>
      ) : isForm && req.status === 'uploaded' ? (
        <Alert tone="success" title="Submitted">
          We received your form. It is locked now; if anything needs to change, we will reopen it
          for you.
        </Alert>
      ) : !ready ? (
        <Alert tone="warning" title="Almost ready">
          They see this until the account has a SharePoint folder: uploads are blocked.
        </Alert>
      ) : isForm && form && open ? (
        <div className="space-y-3">
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-950 ring-1 ring-amber-200">
            Preview: the questions and your office rows as they see them, with blank answers. Their
            own unsent answers are not shown, and nothing here can be submitted.
          </p>
          <FormFiller
            mode="preview"
            schema={form}
            initial={initialValues(form, prefill ?? undefined)}
            listed={listed}
            title={type.name}
            clientName={isBusiness ? account.name : `${account.first_name} ${account.last_name}`}
            businessName={isBusiness ? null : req.business_name}
            taxYear={req.tax_year}
            submittedBy={`${person.first_name} ${person.last_name}`.trim()}
          />
        </div>
      ) : isForm ? (
        <Alert tone="warning" title="This form is being updated">
          They see this because the form&apos;s questions cannot be read. Check the document type.
        </Alert>
      ) : (
        <div className="rounded-2xl border-2 border-dashed border-neutral-300 p-5 text-center text-sm text-neutral-600">
          Here they see Take photo, Scan document and Choose file, and the option to continue on
          their phone. These are hidden while viewing as them.
        </div>
      )}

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
              <li key={u.id} className="rounded-xl bg-white px-3 py-2 ring-1 ring-black/5">
                <span className="block truncate">{u.final_filename}</span>
                <span className="block text-neutral-500">{formatDateTime(u.uploaded_at)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
