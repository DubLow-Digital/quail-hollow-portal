import 'server-only';
import { accountName } from '@/lib/clients/accounts';
import { appEnv } from '@/lib/env';
import { audit } from '@/lib/audit';
import { adminNotifyRecipients, sendEmail } from '@/lib/email/send';
import {
  documentsRequestedEmail,
  inviteEmail,
  newUploadEmail,
  redoNeededEmail,
} from '@/lib/email/templates';
import { serviceSupabase } from '@/lib/supabase/admin';
import { formatDate } from '@/lib/status';
import type { ActorType } from '@/lib/db/types';
import { documentLabel, requestTitle, withNumber } from '@/lib/requests/document-label';
import { periodLabel } from '@/lib/recurring/schedule';

/**
 * Notification emails. Each send is recorded in the audit log (email.sent / email.failed)
 * against the client or request it concerns, by ID only.
 */

interface Actor {
  actorType: ActorType;
  actorId: string | null;
}

function portalUrl(): string {
  return `${appEnv().APP_BASE_URL}/login`;
}

async function record(
  actor: Actor,
  ok: boolean,
  kind: string,
  targetType: 'client' | 'request' | 'upload',
  targetId: string,
) {
  await audit({
    ...actor,
    action: ok ? 'email.sent' : 'email.failed',
    targetType,
    targetId,
    metadata: { kind },
  });
}

/** Everyone approved to sign in for a client, each with their own first name. */
async function approvedRecipients(
  clientId: string,
  fallback: { first_name: string; email: string },
): Promise<{ firstName: string; email: string }[]> {
  const { data } = await serviceSupabase()
    .from('client_users')
    .select('first_name, email')
    .eq('client_id', clientId)
    .neq('status', 'removed');
  const people = (data ?? []).map((p) => ({ firstName: p.first_name, email: p.email }));
  return people.length ? people : [{ firstName: fallback.first_name, email: fallback.email }];
}

async function sendToAll(
  people: { firstName: string; email: string }[],
  build: (firstName: string) => { subject: string; html: string; text: string },
  tag: string,
): Promise<boolean> {
  let anyOk = false;
  for (const person of people) {
    const { ok } = await sendEmail({ to: [person.email], ...build(person.firstName), tag });
    anyOk ||= ok;
  }
  return anyOk;
}

export async function notifyDocumentsRequested(
  actor: Actor,
  clientId: string,
  requestIds: string[],
  options: { note?: string | null; dueDate?: string | null } = {},
): Promise<boolean> {
  const db = serviceSupabase();
  const [{ data: client }, { data: requests }] = await Promise.all([
    db
      .from('clients')
      .select('id, first_name, email, status, invited_at')
      .eq('id', clientId)
      .maybeSingle(),
    db
      .from('document_requests')
      .select(
        'tax_year, business_name, due_date, period_start, period_end, series, document_types(name, sort_order, requires_front_back)',
      )
      .in('id', requestIds),
  ]);
  if (!client || client.status === 'archived' || !requests?.length) return false;

  const items = requests
    .sort(
      (a, b) =>
        (a.document_types?.sort_order ?? 0) - (b.document_types?.sort_order ?? 0) ||
        (a.series ?? 0) - (b.series ?? 0) ||
        (a.period_start ?? '').localeCompare(b.period_start ?? ''),
    )
    .map((r) => {
      const repeating = Boolean(r.period_start && r.period_end);
      return {
        // "Payroll Form 2" when the account repeats the same document more than once.
        name: documentLabel(withNumber(r.document_types, r.series)),
        taxYear: r.tax_year,
        businessName: r.business_name,
        period: repeating ? periodLabel(r.period_start!, r.period_end!) : null,
        // Repeating requests each carry their own due date.
        due: repeating && r.due_date ? formatDate(r.due_date) : null,
      };
    });
  const ok = await sendToAll(
    await approvedRecipients(clientId, client),
    (firstName) =>
      documentsRequestedEmail({
        firstName,
        items,
        portalUrl: portalUrl(),
        dueDate: options.dueDate ? formatDate(options.dueDate) : null,
        note: options.note ?? null,
      }),
    'documents_requested',
  );
  if (ok && !client.invited_at) {
    await db.from('clients').update({ invited_at: new Date().toISOString() }).eq('id', clientId);
  }
  await record(actor, ok, 'documents_requested', 'client', clientId);
  return ok;
}

/** Invites one approved user (the client, or someone added for them) to the portal. */
export async function notifyInvite(
  actor: Actor,
  userId: string,
  options: { invitedBy?: string | null } = {},
): Promise<boolean> {
  const db = serviceSupabase();
  const { data: user } = await db
    .from('client_users')
    .select(
      'id, client_id, first_name, last_name, email, status, clients(kind, business_name, first_name, last_name, email, status)',
    )
    .eq('id', userId)
    .maybeSingle();
  const client = user?.clients;
  if (!user || user.status === 'removed' || !client || client.status === 'archived') return false;
  const { count } = await db
    .from('document_requests')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', user.client_id)
    .in('status', ['requested', 'redo']);
  // A business invite always names the business, even for its owner.
  const isBusiness = client.kind === 'business';
  const isClientThemselves = !isBusiness && user.email === client.email.trim().toLowerCase();
  const email = inviteEmail({
    firstName: user.first_name,
    outstandingCount: count ?? 0,
    portalUrl: portalUrl(),
    accountName: isClientThemselves
      ? null
      : isBusiness
        ? client.business_name
        : `${client.first_name} ${client.last_name}`.trim(),
    accountIsBusiness: isBusiness,
    invitedBy: options.invitedBy ?? null,
  });
  const { ok } = await sendEmail({ to: [user.email], ...email, tag: 'invite' });
  if (ok) {
    const now = new Date().toISOString();
    await db.from('client_users').update({ invited_at: now }).eq('id', user.id);
    await db.from('clients').update({ invited_at: now }).eq('id', user.client_id);
  }
  await record(actor, ok, 'invite', 'client', user.client_id);
  return ok;
}

export async function notifyRedo(actor: Actor, requestId: string): Promise<boolean> {
  const { data: request } = await serviceSupabase()
    .from('document_requests')
    .select(
      'id, client_id, redo_note, tax_year, business_name, clients(first_name, email, status), document_types(name, requires_front_back)',
    )
    .eq('id', requestId)
    .maybeSingle();
  if (!request?.clients || request.clients.status === 'archived' || !request.redo_note)
    return false;
  const name = documentLabel(request.document_types, 'a document');
  const note = request.redo_note;
  const ok = await sendToAll(
    await approvedRecipients(request.client_id, request.clients),
    (firstName) =>
      redoNeededEmail({
        firstName,
        documentName: `${request.tax_year ? `${name} (${request.tax_year})` : name}${request.business_name ? ` for ${request.business_name}` : ''}`,
        note,
        portalUrl: portalUrl(),
      }),
    'redo_needed',
  );
  await record(actor, ok, 'redo_needed', 'request', requestId);
  return ok;
}

export async function notifyNewUpload(uploadId: string): Promise<boolean> {
  const { data: upload } = await serviceSupabase()
    .from('uploads')
    .select(
      'id, client_id, clients(kind, business_name, first_name, last_name), document_requests(tax_year, period_start, period_end, series, document_types(name, requires_front_back))',
    )
    .eq('id', uploadId)
    .maybeSingle();
  if (!upload?.clients) return false;
  let recipients: string[];
  try {
    recipients = adminNotifyRecipients();
  } catch {
    return false;
  }
  const email = newUploadEmail({
    clientName: accountName(upload.clients),
    // A repeating request names its period ("Payroll Form 2, Dec 1 – 15, 2026").
    documentName: upload.document_requests?.period_start
      ? requestTitle(upload.document_requests.document_types, upload.document_requests)
      : documentLabel(upload.document_requests?.document_types, 'a document'),
    taxYear: upload.document_requests?.period_start
      ? null
      : (upload.document_requests?.tax_year ?? null),
    adminUrl: `${appEnv().APP_BASE_URL}/admin/clients/${upload.client_id}`,
  });
  const { ok } = await sendEmail({
    to: recipients,
    ...email,
    tag: 'new_upload',
    idempotencyKey: `upload-${uploadId}`,
  });
  await record({ actorType: 'system', actorId: null }, ok, 'new_upload', 'upload', uploadId);
  return ok;
}
