import { notFound } from 'next/navigation';
import { requireAdmin } from '@/lib/auth/admin';
import { audit } from '@/lib/audit';
import { requestMeta } from '@/lib/request-meta';
import { serviceSupabase } from '@/lib/supabase/admin';
import { viewAsPerson } from '@/lib/clients/view-as';
import { pickActiveAccount } from '@/lib/clients/accounts';
import { Alert, EmptyState } from '@/components/ui';
import { Checklist, outstandingCounts } from '@/components/client/checklist';

/** The checklist exactly as this person sees it after signing in, read only. */
export default async function ViewAsChecklistPage({
  params,
  searchParams,
}: {
  params: Promise<{ userId: string }>;
  searchParams: Promise<{ account?: string }>;
}) {
  const admin = await requireAdmin();
  const { userId } = await params;
  const { account } = await searchParams;
  const person = await viewAsPerson(userId);
  if (!person) notFound();

  if (!person.accounts.length) {
    return (
      <EmptyState title="Nothing to show">
        This person has no account they can see right now (each one is archived), so they cannot
        sign in.
      </EmptyState>
    );
  }

  // Service role read, limited to exactly the accounts this person can see.
  const { data: requests, error } = await serviceSupabase()
    .from('document_requests')
    .select(
      'id, client_id, status, tax_year, period_start, period_end, series, business_name, redo_note, due_date, status_changed_at, document_types(name, sort_order, requires_front_back, kind)',
    )
    .in(
      'client_id',
      person.accounts.map((a) => a.id),
    );
  const all = requests ?? [];
  const counts = outstandingCounts(all);
  const active = pickActiveAccount(person.accounts, account, counts) ?? person.accounts[0]!;

  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: 'admin.viewed_as',
    targetType: 'client_user',
    targetId: person.userId,
    metadata: { client: active.id },
    meta: await requestMeta(),
  });

  const base = `/admin/view-as/${person.userId}`;
  return (
    <div className="space-y-6">
      {error ? <Alert tone="error">Could not load the list. Please refresh.</Alert> : null}
      <Checklist
        firstName={person.first_name}
        accounts={person.accounts}
        active={active}
        counts={counts}
        requests={all.filter((r) => r.client_id === active.id)}
        accountHref={(id) => `${base}?account=${id}`}
        requestHref={(id) => `${base}/request/${id}`}
      />
      {person.accounts.some((a) => a.role === 'primary') ? (
        <p className="text-center text-sm text-neutral-500">
          As a main contact they also see People, where they can add and remove others.
        </p>
      ) : null}
    </div>
  );
}
