import Link from 'next/link';
import { requireClient } from '@/lib/auth/client';
import { pickActiveAccount } from '@/lib/clients/accounts';
import { Alert } from '@/components/ui';
import { Checklist, outstandingCounts } from '@/components/client/checklist';

export const metadata = { title: 'Your documents' };

export default async function ChecklistPage({
  searchParams,
}: {
  searchParams: Promise<{ file?: string; account?: string }>;
}) {
  const ctx = await requireClient();
  const { file: fileNotice, account } = await searchParams;

  // Row level security limits this to the requests of the accounts this person may see.
  const { data: requests, error } = await ctx.supabase
    .from('document_requests')
    .select(
      'id, client_id, status, tax_year, period_start, period_end, series, business_name, redo_note, due_date, status_changed_at, document_types(name, sort_order, requires_front_back, kind)',
    );
  const all = requests ?? [];
  const counts = outstandingCounts(all);
  // The account asked for, else the first one with something still needed.
  const active = pickActiveAccount(ctx.accounts, account, counts) ?? ctx.client;

  return (
    <div className="space-y-6">
      {fileNotice === 'missing' ? (
        <Alert tone="warning" title="That file is not available">
          It may have been moved or removed by our office. Please call us if you need a copy.
        </Alert>
      ) : null}
      {error ? (
        <Alert tone="error">We could not load your list. Please refresh the page.</Alert>
      ) : null}

      <Checklist
        firstName={ctx.person.first_name}
        accounts={ctx.accounts}
        active={active}
        counts={counts}
        requests={all.filter((r) => r.client_id === active.id)}
        accountHref={(id) => `/?account=${id}`}
        requestHref={(id) => `/request/${id}`}
      />

      <p className="text-center text-sm">
        <Link
          href="/account/setup"
          prefetch={false}
          className="font-medium text-brand-700 underline"
        >
          Sign-in options
        </Link>
      </p>
    </div>
  );
}
