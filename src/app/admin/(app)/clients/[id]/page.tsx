import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireAdmin } from '@/lib/auth/admin';
import { serviceSupabase } from '@/lib/supabase/admin';
import { UUID_RE } from '@/lib/actions';
import { documentLabel, withNumber } from '@/lib/requests/document-label';
import {
  CLIENT_STATUS,
  REQUEST_STATUS,
  UPLOAD_STATUS,
  formatDate,
  formatDateTime,
  isAbandonedUpload,
} from '@/lib/status';
import { formatBytes } from '@/lib/files/types';
import { subfolderNeedsBusiness } from '@/lib/naming/folders';
import { firmDateStamp } from '@/lib/naming/filename';
import { Alert, Badge, Card, EmptyState, PageHeader } from '@/components/ui';
import { ActionButtonForm } from '@/components/action-forms';
import { syncConfigured } from '@/lib/env';
import { SYNC_ERROR_MESSAGES } from '@/lib/sync/hub';
import { notionPageUrl } from '@/lib/sync/protocol';
import { ClientForm } from '../client-form';
import { listApprovedUsers } from '@/lib/clients/manage-users';
import { PeopleList } from '@/components/people/people-list';
import { AddPersonForm } from '@/components/people/add-person-form';
import {
  addPersonAction,
  invitePersonAction,
  makePrimaryAction,
  removePersonAction,
  renamePersonAction,
  resetPersonAction,
} from '../people-actions';
import { syncClientAction } from '../sync-actions';
import { familyOverview } from '@/lib/clients/family';
import { AccessGrid, BusinessForm } from '../business-forms';
import { createBusinessAction, saveAccessAction, updateBusinessAction } from '../business-actions';
import { FolderBrowser } from '../folder-browser';
import { AssignRequestsForm } from '../assign-requests-form';
import { parseFormSchema, prefillTables } from '@/lib/forms/schema';
import { RedoForm } from '../redo-form';
import {
  acceptRequestAction,
  assignRequestsAction,
  cancelRequestAction,
  redoRequestAction,
  sendInviteAction,
} from '../request-actions';
import {
  createFolderAction,
  linkFolderAction,
  setArchivedAction,
  unlinkFolderAction,
  updateClientAction,
} from '../actions';
import {
  deleteScheduleAction,
  saveScheduleAction,
  setScheduleActiveAction,
} from '../schedule-actions';
import { ScheduleForm } from '../schedule-form';
import { repeatProblem, ruleFromRow } from '@/lib/recurring/run';
import {
  describeDue,
  describeFrequency,
  describeSend,
  occurrence,
  periodContaining,
  periodLabel,
  shortDate,
} from '@/lib/recurring/schedule';

export const metadata = { title: 'Client' };

export default async function ClientDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    created?: string;
    imported?: string;
    person_removed?: string;
    business_created?: string;
    access_failed?: string;
  }>;
}) {
  await requireAdmin();
  const { id } = await params;
  const {
    created,
    imported,
    person_removed: personRemoved,
    business_created: businessCreated,
    access_failed: accessFailed,
  } = await searchParams;
  if (!UUID_RE.test(id)) notFound();

  const db = serviceSupabase();
  const [
    { data: client },
    { data: requests },
    { data: types },
    { data: bundles },
    people,
    { data: schedules },
  ] = await Promise.all([
    db.from('clients').select('*').eq('id', id).maybeSingle(),
    db
      .from('document_requests')
      .select(
        'id, status, tax_year, business_name, note_to_client, redo_note, requested_at, due_date, status_changed_at, schedule_id, period_start, period_end, series, document_types(name, sort_order, requires_front_back, kind, form_schema), uploads(id, final_filename, size_bytes, page_count, capture_method, status, uploaded_at, started_at, sharepoint_web_url, failure_reason, sender:client_users(first_name, last_name))',
      )
      .eq('client_id', id)
      .order('requested_at', { ascending: false }),
    db
      .from('document_types')
      .select('id, name, requires_year, target_subfolder, kind, form_schema')
      .eq('active', true)
      .order('sort_order')
      .order('name'),
    db
      .from('request_bundles')
      .select('id, name, request_bundle_items(document_type_id)')
      .order('name'),
    listApprovedUsers(id),
    db
      .from('request_schedules')
      .select(
        'id, document_type_id, seq, frequency, start_date, day_a, day_b, send_anchor, send_offset_days, due_days, business_name, note_to_client, notify, active, next_period_start, document_types(name, requires_front_back)',
      )
      .eq('client_id', id)
      .order('created_at'),
  ]);
  if (!client) notFound();

  // A business is filed under an individual client (its household); the family view shows
  // the household, its businesses and who can see which.
  const isBusiness = client.kind === 'business';
  const householdId = isBusiness ? client.parent_client_id : client.id;
  const family = householdId ? await familyOverview(householdId) : null;
  const household = isBusiness
    ? (family?.accounts.find((a) => a.id === householdId) ?? null)
    : null;
  const { data: parentFolder } =
    isBusiness && householdId
      ? await db
          .from('clients')
          .select('sharepoint_folder_path')
          .eq('id', householdId)
          .maybeSingle()
      : { data: null };
  const businesses = family?.accounts.filter((a) => a.kind === 'business') ?? [];
  const title = isBusiness
    ? (client.business_name ?? 'Business')
    : `${client.first_name} ${client.last_name}`;

  const open = (requests ?? []).filter((r) => r.status !== 'accepted');
  const done = (requests ?? []).filter((r) => r.status === 'accepted');
  const today = firmDateStamp(new Date());
  const currentYear = Number(today.slice(0, 4));

  // Repeating requests: the last period each one already asked for, and which documents
  // can repeat (a form that needs office rows each time cannot).
  const lastPeriodEnd = new Map<string, string>();
  for (const r of requests ?? []) {
    if (!r.schedule_id || !r.period_end) continue;
    const seen = lastPeriodEnd.get(r.schedule_id);
    if (!seen || r.period_end > seen) lastPeriodEnd.set(r.schedule_id, r.period_end);
  }
  // Numbers in use per document: several for one document read "Payroll Form 1", "… 2".
  const numbersByType = new Map<string, { id: string; seq: number }[]>();
  for (const s of schedules ?? []) {
    numbersByType.set(s.document_type_id, [
      ...(numbersByType.get(s.document_type_id) ?? []),
      { id: s.id, seq: s.seq },
    ]);
  }
  const numbersInUse = (exceptId?: string) =>
    Object.fromEntries(
      [...numbersByType].map(([typeId, list]) => [
        typeId,
        list.filter((x) => x.id !== exceptId).map((x) => x.seq),
      ]),
    );
  const scheduleNumber = (s: { document_type_id: string; seq: number }) =>
    (numbersByType.get(s.document_type_id)?.length ?? 0) > 1 ? s.seq : null;
  const repeatableTypes = (types ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    needsBusiness: !isBusiness && subfolderNeedsBusiness(t.target_subfolder),
    problem: repeatProblem({ ...t, active: true }),
  }));

  const sync = syncConfigured();
  const status = CLIENT_STATUS[client.status];
  const archived = client.status === 'archived';

  return (
    <div className="space-y-6">
      <PageHeader
        title={title}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={status.tone}>{status.label}</Badge>
            {isBusiness ? (
              <>
                <Badge tone="blue">Business</Badge>
                {household ? (
                  <span>
                    Part of{' '}
                    <Link
                      href={`/admin/clients/${household.id}`}
                      className="font-medium text-brand-700 underline"
                    >
                      {household.name}
                    </Link>
                  </span>
                ) : (
                  <span>Not filed under a client</span>
                )}
              </>
            ) : (
              <span>{client.email}</span>
            )}
            {client.last_login_at ? (
              <span>· Last sign-in {formatDateTime(client.last_login_at)}</span>
            ) : null}
          </span>
        }
      />
      {created ? (
        <Alert tone="success" title="Client added">
          Link or create their SharePoint folder, then request documents.
        </Alert>
      ) : null}
      {imported ? (
        <Alert tone="success" title="Client imported">
          They are linked in Notion and Lead Alchemist. No invite has been sent yet. Link or create
          their SharePoint folder, request documents, then send the invite.
        </Alert>
      ) : null}
      {businessCreated ? (
        <Alert tone="success" title="Business added">
          Link or create its SharePoint folder, then request documents. Its files are named after
          the business and saved in its own folder.
        </Alert>
      ) : null}
      {accessFailed ? (
        <Alert tone="warning">
          Some people could not be given access. Check People who can sign in below.
        </Alert>
      ) : null}
      {personRemoved ? (
        <Alert tone="success">Removed. They no longer see this account.</Alert>
      ) : null}
      {archived ? (
        <Alert tone="warning" title="Archived">
          This client cannot sign in or see any requests.
        </Alert>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2 className="mb-4 text-lg font-semibold text-brand-900">SharePoint folder</h2>
          {client.sharepoint_folder_id ? (
            <div className="space-y-3">
              <p className="text-sm">
                Linked to <span className="font-medium">{client.sharepoint_folder_path}</span>
              </p>
              <div className="flex flex-wrap gap-2">
                <Link
                  href={`/admin/files?folder=${encodeURIComponent(client.sharepoint_folder_id)}`}
                  className="inline-flex min-h-9 items-center rounded-xl bg-brand-700 px-3 text-sm font-medium text-white hover:bg-brand-800"
                >
                  Browse files
                </Link>
                {client.sharepoint_folder_web_url ? (
                  <a
                    href={client.sharepoint_folder_web_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-9 items-center rounded-xl px-3 text-sm font-medium text-brand-800 ring-1 ring-brand-200 hover:bg-brand-50"
                  >
                    Open in SharePoint ↗
                  </a>
                ) : null}
                <ActionButtonForm
                  action={unlinkFolderAction}
                  hidden={{ client_id: client.id }}
                  label="Unlink folder"
                  variant="ghost"
                  confirm="Unlink this folder? Nothing in SharePoint is deleted."
                />
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <Alert tone="warning">
                Uploads are blocked until this client has a folder. Link their existing folder or
                create a new one.
              </Alert>
              <div>
                <h3 className="mb-2 text-sm font-semibold text-neutral-800">
                  Link existing folder
                </h3>
                <FolderBrowser clientId={client.id} action={linkFolderAction} />
              </div>
              <div className="border-t border-neutral-100 pt-4">
                <h3 className="mb-1 text-sm font-semibold text-neutral-800">
                  Or create a new folder
                </h3>
                <p className="mb-2 text-sm text-neutral-600">
                  {isBusiness
                    ? parentFolder?.sharepoint_folder_path
                      ? `Creates “${client.business_name}” in ${parentFolder.sharepoint_folder_path}/Businesses.`
                      : `Creates “${client.business_name}” in the client folders root. Link ${household?.name ?? 'the client'}'s folder first to file it under their Businesses folder.`
                    : `Creates “${client.last_name}, ${client.first_name}” with Individual (ID, Tax Returns, Income Documents), Businesses and Dependents.`}
                </p>
                <ActionButtonForm
                  action={createFolderAction}
                  hidden={{ client_id: client.id }}
                  label="Create folder"
                  pendingLabel="Creating…"
                />
              </div>
            </div>
          )}
        </Card>

        <Card>
          <h2 className="mb-4 text-lg font-semibold text-brand-900">
            {isBusiness ? 'Business details' : 'Profile'}
          </h2>
          {isBusiness ? (
            <BusinessForm
              action={updateBusinessAction}
              submitLabel="Save changes"
              hidden={{ client_id: client.id }}
              values={{
                business_name: client.business_name,
                entity_type: client.entity_types[0] ?? null,
                phone: client.phone,
              }}
            />
          ) : (
            <ClientForm
              action={updateClientAction}
              submitLabel="Save changes"
              values={{
                id: client.id,
                first_name: client.first_name,
                last_name: client.last_name,
                email: client.email,
                phone: client.phone,
                entity_types: client.entity_types,
              }}
            />
          )}
          {isBusiness ? null : (
            <div className="mt-6 space-y-3 border-t border-neutral-100 pt-4">
              <h3 className="text-sm font-semibold text-neutral-800">Notion and Lead Alchemist</h3>
              {sync ? (
                <>
                  <ul className="space-y-1 text-sm">
                    <li className="flex flex-wrap items-center gap-2">
                      <span className="w-28 text-neutral-600">Notion</span>
                      {client.notion_page_id ? (
                        <a
                          href={notionPageUrl(client.notion_page_id)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-medium text-brand-700 hover:underline"
                        >
                          Linked · Open ↗
                        </a>
                      ) : (
                        <span className="text-neutral-500">Not linked</span>
                      )}
                    </li>
                    <li className="flex flex-wrap items-center gap-2">
                      <span className="w-28 text-neutral-600">Lead Alchemist</span>
                      {client.ghl_contact_id ? (
                        <span className="font-medium text-emerald-800">Linked</span>
                      ) : (
                        <span className="text-neutral-500">Not linked</span>
                      )}
                    </li>
                  </ul>
                  <p className="text-xs text-neutral-500">
                    {client.sync_state === 'error'
                      ? `Last sync failed: ${SYNC_ERROR_MESSAGES[client.sync_error ?? ''] ?? 'unknown error'}`
                      : client.sync_state === 'pending'
                        ? 'Sync in progress…'
                        : client.synced_at
                          ? `Last synced ${formatDateTime(client.synced_at)}`
                          : 'Not synced yet.'}
                  </p>
                  <ActionButtonForm
                    action={syncClientAction}
                    hidden={{ client_id: client.id }}
                    label="Sync now"
                    pendingLabel="Syncing…"
                  />
                </>
              ) : (
                <p className="text-sm text-neutral-500">Sync is not set up yet.</p>
              )}
            </div>
          )}
          <div className="mt-6 border-t border-neutral-100 pt-4">
            <ActionButtonForm
              action={setArchivedAction}
              hidden={{ client_id: client.id, archive: archived ? '0' : '1' }}
              label={
                archived
                  ? isBusiness
                    ? 'Restore business'
                    : 'Restore client'
                  : isBusiness
                    ? 'Archive business'
                    : 'Archive client'
              }
              variant={archived ? 'secondary' : 'danger'}
              confirm={
                archived
                  ? undefined
                  : isBusiness
                    ? 'Archive this business? Nobody will see it in the portal. People keep their other accounts.'
                    : 'Archive this client? They will no longer be able to sign in.'
              }
            />
          </div>
        </Card>
      </div>

      {!isBusiness && !archived ? (
        <Card>
          <h2 className="text-lg font-semibold text-brand-900">Businesses</h2>
          <p className="mt-1 text-sm text-neutral-600">
            Each business has its own SharePoint folder, requests and files, and you choose who can
            see it.
          </p>
          {businesses.length ? (
            <ul className="mt-3 divide-y divide-neutral-100">
              {businesses.map((b) => (
                <li key={b.id} className="flex items-center justify-between gap-3 py-3">
                  <Link
                    href={`/admin/clients/${b.id}`}
                    className="font-medium text-brand-700 hover:underline"
                  >
                    {b.name}
                  </Link>
                  {family?.outstanding[b.id] ? (
                    <Badge tone="amber">{family.outstanding[b.id]} outstanding</Badge>
                  ) : (
                    <Badge tone="green">Nothing outstanding</Badge>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-neutral-500">No businesses yet.</p>
          )}
          <details className="mt-4 rounded-xl border border-neutral-200 p-4">
            <summary className="cursor-pointer font-medium text-brand-900">Add a business</summary>
            <div className="mt-3">
              <BusinessForm
                action={createBusinessAction}
                submitLabel="Add business"
                hidden={{ parent_client_id: client.id }}
                people={people.map((p) => ({
                  id: p.id,
                  email: p.email,
                  name: `${p.first_name} ${p.last_name}`.trim() || p.email,
                  primary: p.role === 'primary',
                }))}
              />
            </div>
          </details>
        </Card>
      ) : null}

      {family && family.accounts.length > 1 && family.people.length ? (
        <Card>
          <h2 className="text-lg font-semibold text-brand-900">Who sees what</h2>
          <p className="mt-1 mb-4 text-sm text-neutral-600">
            Everyone with access to {family.accounts[0]!.name} or any of their businesses. To add
            someone new, use Add someone on the account they should see.
          </p>
          <AccessGrid
            action={saveAccessAction}
            householdId={family.accounts[0]!.id}
            accounts={family.accounts.map((a) => ({ id: a.id, name: a.name, kind: a.kind }))}
            people={family.people}
            version={family.version}
          />
        </Card>
      ) : null}

      <Card>
        <h2 className="text-lg font-semibold text-brand-900">People who can sign in</h2>
        <p className="mt-1 text-sm text-neutral-600">
          {isBusiness
            ? 'The owners and anyone they rely on, such as a business partner or bookkeeper. Each person signs in on their own and sees every request for this business. Someone added here sees only this business unless they are given others.'
            : 'The client and anyone they rely on, such as an office manager or a spouse. Each person signs in on their own and sees every request for this client.'}{' '}
          The main contact can also add and remove people from inside the portal. View as shows the
          portal exactly as that person sees it, read only.
        </p>
        <div className="mt-3">
          {people.length ? (
            <PeopleList
              people={people}
              viewAs={!archived}
              actions={{
                invite: invitePersonAction,
                remove: removePersonAction,
                reset: resetPersonAction,
                makePrimary: makePrimaryAction,
                rename: renamePersonAction,
              }}
            />
          ) : (
            <EmptyState
              title={`Nobody can sign in for this ${isBusiness ? 'business' : 'client'} yet`}
            />
          )}
        </div>
        {!archived ? (
          <details className="mt-4 rounded-xl border border-neutral-200 p-4">
            <summary className="cursor-pointer font-medium text-brand-900">Add someone</summary>
            <div className="mt-3">
              <AddPersonForm action={addPersonAction} hidden={{ client_id: client.id }} />
            </div>
          </details>
        ) : null}
      </Card>

      <Card>
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg font-semibold text-brand-900">Document requests</h2>
          {!archived ? (
            <ActionButtonForm
              action={sendInviteAction}
              hidden={{ client_id: client.id }}
              label={
                client.invited_at ? 'Resend invite to main contact' : 'Send invite to main contact'
              }
              pendingLabel="Sending…"
            />
          ) : null}
        </div>
        {client.invited_at ? (
          <p className="mb-4 text-sm text-neutral-600">
            Last invited {formatDateTime(client.invited_at)}.
          </p>
        ) : null}
        {!client.sharepoint_folder_id && open.length ? (
          <div className="mb-4">
            <Alert tone="warning">
              {isBusiness ? 'Nobody can upload for this business' : 'The client cannot upload'}{' '}
              until a SharePoint folder is linked.
            </Alert>
          </div>
        ) : null}
        {open.length === 0 && done.length === 0 ? (
          <EmptyState title="No documents requested yet" />
        ) : (
          <ul className="divide-y divide-neutral-100">
            {[...open, ...done].map((r) => {
              const s = REQUEST_STATUS[r.status];
              const uploads = [...r.uploads].sort((a, b) => (b.started_at > a.started_at ? 1 : -1));
              const complete = uploads.filter((u) => u.status === 'complete');
              return (
                <li key={r.id} className="space-y-2 py-4">
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className="font-medium text-brand-900">
                        {documentLabel(withNumber(r.document_types, r.series))}
                        {r.period_start && r.period_end
                          ? ` · ${periodLabel(r.period_start, r.period_end)}`
                          : r.tax_year
                            ? ` (${r.tax_year})`
                            : ''}
                        {r.business_name ? ` · ${r.business_name}` : ''}
                      </p>
                      <p className="text-xs text-neutral-500">
                        {r.schedule_id ? 'Repeating · ' : ''}
                        Requested {formatDate(r.requested_at)}
                        {r.due_date ? ` · Due ${formatDate(r.due_date)}` : ''}
                        {' · '}Updated {formatDateTime(r.status_changed_at)}
                      </p>
                      {r.note_to_client ? (
                        <p className="mt-1 text-sm text-neutral-700">Note: {r.note_to_client}</p>
                      ) : null}
                      {r.status === 'redo' && r.redo_note ? (
                        <p className="mt-1 text-sm text-red-800">Redo: {r.redo_note}</p>
                      ) : null}
                    </div>
                    <Badge tone={s.tone}>{s.admin}</Badge>
                  </div>
                  {uploads.length ? (
                    <ul className="space-y-1 rounded-xl bg-neutral-50 p-3 text-sm">
                      {uploads.map((u) => (
                        <li
                          key={u.id}
                          className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <span className="min-w-0 truncate">
                            {u.final_filename}
                            <span className="text-neutral-500">
                              {u.size_bytes ? ` · ${formatBytes(u.size_bytes)}` : ''}
                              {u.page_count && u.page_count > 1 ? ` · ${u.page_count} pages` : ''}
                              {` · ${u.capture_method}`}
                              {u.uploaded_at ? ` · ${formatDateTime(u.uploaded_at)}` : ''}
                              {u.sender
                                ? ` · sent by ${`${u.sender.first_name} ${u.sender.last_name}`.trim()}`
                                : ''}
                            </span>
                          </span>
                          <span className="flex items-center gap-2">
                            {isAbandonedUpload(u.status, u.started_at) ? (
                              <Badge>Did not finish</Badge>
                            ) : (
                              <Badge tone={UPLOAD_STATUS[u.status].tone}>
                                {UPLOAD_STATUS[u.status].label}
                              </Badge>
                            )}
                            {u.status === 'complete' && u.sharepoint_web_url ? (
                              <a
                                href={u.sharepoint_web_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="font-medium text-brand-700 hover:underline"
                              >
                                Open in SharePoint ↗
                              </a>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <div className="flex flex-wrap items-start gap-2">
                    {r.status === 'uploaded' ? (
                      <ActionButtonForm
                        action={acceptRequestAction}
                        hidden={{ request_id: r.id }}
                        label="Accept"
                        variant="primary"
                      />
                    ) : null}
                    {r.status === 'uploaded' ||
                    (r.status === 'accepted' && !formRowsCleared(r.document_types)) ? (
                      <RedoForm requestId={r.id} action={redoRequestAction} />
                    ) : null}
                    {(r.status === 'requested' || r.status === 'redo') && complete.length === 0 ? (
                      <ActionButtonForm
                        action={cancelRequestAction}
                        hidden={{ request_id: r.id }}
                        label="Remove request"
                        variant="ghost"
                        confirm="Remove this request? The client will no longer see it."
                      />
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {!archived ? (
        <Card>
          <h2 className="mb-4 text-lg font-semibold text-brand-900">Request documents</h2>
          <AssignRequestsForm
            clientId={client.id}
            action={assignRequestsAction}
            defaultTaxYear={currentYear - 1}
            types={(types ?? []).map((t) => {
              const parsedForm = t.kind === 'form' ? parseFormSchema(t.form_schema) : null;
              return {
                id: t.id,
                name: t.name,
                requiresYear: t.requires_year,
                // A business account's requests are for that business automatically.
                needsBusiness: !isBusiness && subfolderNeedsBusiness(t.target_subfolder),
                isForm: t.kind === 'form',
                prefillTables: parsedForm?.ok ? prefillTables(parsedForm.schema) : [],
              };
            })}
            bundles={(bundles ?? []).map((b) => ({
              id: b.id,
              name: b.name,
              typeIds: b.request_bundle_items.map((i) => i.document_type_id),
            }))}
          />
        </Card>
      ) : null}

      <Card>
        <h2 className="text-lg font-semibold text-brand-900">Repeating requests</h2>
        <p className="mt-1 mb-4 text-sm text-neutral-600">
          Ask for the same document every week, every 2 weeks, twice a month or every month. Each
          period gets its own request, created automatically when it is due to go out.
        </p>
        {(schedules ?? []).length === 0 ? (
          <EmptyState title="No repeating requests" />
        ) : (
          <ul className="divide-y divide-neutral-100">
            {(schedules ?? []).map((s) => {
              const rule = ruleFromRow(s);
              const next = s.active
                ? occurrence(rule, periodContaining(rule, s.next_period_start))
                : null;
              return (
                <li key={s.id} className="space-y-2 py-4">
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className="font-medium text-brand-900">
                        {documentLabel(withNumber(s.document_types, scheduleNumber(s)))}
                        {s.business_name ? ` · ${s.business_name}` : ''}
                      </p>
                      <p className="text-xs text-neutral-500">
                        {describeFrequency(rule)} · sent {describeSend(rule)} ·{' '}
                        {describeDue(rule.dueDays)}
                        {s.notify ? '' : ' · no email'}
                      </p>
                      {next ? (
                        <p className="mt-1 text-sm text-neutral-700">
                          Next: {periodLabel(next.start, next.end)}, goes out{' '}
                          {shortDate(next.sendDate)}
                        </p>
                      ) : null}
                      {s.note_to_client ? (
                        <p className="mt-1 text-sm text-neutral-700">Note: {s.note_to_client}</p>
                      ) : null}
                    </div>
                    <Badge tone={s.active ? 'green' : 'neutral'}>
                      {s.active ? 'On' : 'Paused'}
                    </Badge>
                  </div>
                  {!archived ? (
                    <>
                      <div className="flex flex-wrap items-start gap-2">
                        <ActionButtonForm
                          action={setScheduleActiveAction}
                          hidden={{ schedule_id: s.id, active: s.active ? 'false' : 'true' }}
                          label={s.active ? 'Pause' : 'Resume'}
                          pendingLabel="Saving…"
                        />
                        <ActionButtonForm
                          action={deleteScheduleAction}
                          hidden={{ schedule_id: s.id }}
                          label="Delete"
                          variant="ghost"
                          confirm="Delete this repeating request? Requests already sent stay as they are."
                        />
                      </div>
                      <details>
                        <summary className="cursor-pointer text-sm font-medium text-brand-700">
                          Change
                        </summary>
                        <div className="mt-3">
                          <ScheduleForm
                            clientId={client.id}
                            types={repeatableTypes}
                            today={today}
                            action={saveScheduleAction}
                            numbersInUse={numbersInUse(s.id)}
                            initial={{
                              id: s.id,
                              documentTypeId: s.document_type_id,
                              seq: s.seq,
                              frequency: s.frequency,
                              startDate: s.start_date,
                              dayA: s.day_a,
                              dayB: s.day_b,
                              send: `${s.send_anchor}:${s.send_offset_days}`,
                              due: s.due_days === null ? '' : String(s.due_days),
                              businessName: s.business_name ?? '',
                              note: s.note_to_client ?? '',
                              notify: s.notify,
                              lastPeriodEnd: lastPeriodEnd.get(s.id) ?? null,
                            }}
                          />
                        </div>
                      </details>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {!archived ? (
          <details className="mt-4" open={(schedules ?? []).length === 0}>
            <summary className="cursor-pointer text-sm font-semibold text-brand-700">
              Add a repeating request
            </summary>
            <div className="mt-3">
              <ScheduleForm
                clientId={client.id}
                types={repeatableTypes}
                today={today}
                action={saveScheduleAction}
                numbersInUse={numbersInUse()}
              />
            </div>
          </details>
        ) : null}
      </Card>
    </div>
  );
}

/** An accepted form with office rows: the rows were cleared on accept, so it cannot reopen. */
function formRowsCleared(type: { kind: string; form_schema: unknown } | null | undefined): boolean {
  if (type?.kind !== 'form') return false;
  const parsed = parseFormSchema(type.form_schema);
  return parsed.ok && prefillTables(parsed.schema).length > 0;
}
