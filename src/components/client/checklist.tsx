import Link from 'next/link';
import { REQUEST_STATUS, formatDate } from '@/lib/status';
import { firmDateStamp } from '@/lib/naming/filename';
import { Badge, EmptyState, cx } from '@/components/ui';
import { requestTitle } from '@/lib/requests/document-label';
import type { ClientKind, RequestStatus } from '@/lib/db/types';
import { isOutstanding } from '@/lib/clients/accounts';

export { outstandingCounts } from '@/lib/clients/accounts';

/**
 * The client checklist: the accounts a person may see (as a switcher, when more than one)
 * and the requests of the account shown. Shared by the client's own page and the admin's
 * read-only "view as" page, so both show exactly the same thing.
 */

export interface ChecklistAccount {
  id: string;
  name: string;
  kind: ClientKind;
}

export interface ChecklistRequest {
  id: string;
  status: RequestStatus;
  tax_year: number | null;
  period_start?: string | null;
  period_end?: string | null;
  /** Its number when the account repeats the same document more than once. */
  series?: number | null;
  business_name: string | null;
  redo_note: string | null;
  due_date: string | null;
  status_changed_at: string;
  document_types: {
    name: string;
    sort_order: number;
    requires_front_back: boolean;
    kind: string;
  } | null;
}

export function Checklist({
  firstName,
  accounts,
  active,
  counts,
  requests,
  accountHref,
  requestHref,
}: {
  firstName: string;
  accounts: readonly ChecklistAccount[];
  active: ChecklistAccount;
  counts: Readonly<Record<string, number>>;
  /** This account's requests only. */
  requests: readonly ChecklistRequest[];
  accountHref: (accountId: string) => string;
  requestHref: (requestId: string) => string;
}) {
  const today = firmDateStamp(new Date());
  const byDue = (a: ChecklistRequest, b: ChecklistRequest) =>
    (a.due_date ?? '9999-12-31').localeCompare(b.due_date ?? '9999-12-31') ||
    (a.document_types?.sort_order ?? 0) - (b.document_types?.sort_order ?? 0);
  const outstanding = requests.filter((r) => isOutstanding(r.status)).sort(byDue);
  const received = requests
    .filter((r) => r.status === 'uploaded' || r.status === 'accepted')
    .sort((a, b) => b.status_changed_at.localeCompare(a.status_changed_at));
  const several = accounts.length > 1;
  // "from you" reads right only on the person's own household account.
  const forWhom = active.kind === 'business' || several ? `for ${active.name}` : 'from you';
  const n = outstanding.length;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-serif text-2xl font-semibold text-brand-900">Hello, {firstName}</h1>
        {!several && active.kind === 'business' ? (
          <p className="mt-1 text-sm font-medium text-neutral-600">{active.name}</p>
        ) : null}
      </div>

      {several ? (
        <nav aria-label="Your accounts" className="-mx-1 flex flex-wrap gap-2">
          {accounts.map((a) => {
            const current = a.id === active.id;
            const count = counts[a.id] ?? 0;
            return (
              <Link
                key={a.id}
                href={accountHref(a.id)}
                prefetch={false}
                aria-current={current ? 'page' : undefined}
                className={cx(
                  'flex min-h-11 items-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition',
                  current
                    ? 'bg-brand-700 text-white'
                    : 'bg-white text-brand-800 ring-1 ring-brand-200 hover:bg-brand-50',
                )}
              >
                <span>{a.name}</span>
                {count ? (
                  <span
                    className={cx(
                      'rounded-full px-2 py-0.5 text-xs font-semibold',
                      current ? 'bg-white/20 text-white' : 'bg-amber-100 text-amber-900',
                    )}
                  >
                    {count}
                    <span className="sr-only"> still needed</span>
                  </span>
                ) : (
                  <span aria-hidden="true" className={current ? 'text-white' : 'text-sage-700'}>
                    ✓
                  </span>
                )}
              </Link>
            );
          })}
        </nav>
      ) : null}

      <p className="text-neutral-700">
        {n
          ? `We need ${n} document${n === 1 ? '' : 's'} ${forWhom}. Tap one to get started.`
          : several
            ? `${active.name} is all caught up. Thank you!`
            : 'You are all caught up. Thank you!'}
      </p>

      <section aria-labelledby="needed-heading" className="space-y-3">
        <h2
          id="needed-heading"
          className="text-sm font-semibold tracking-wide text-neutral-600 uppercase"
        >
          Still needed
        </h2>
        {outstanding.length === 0 ? (
          <EmptyState title="Nothing needed right now" />
        ) : (
          <ul className="space-y-3">
            {outstanding.map((r) => {
              const overdue = r.due_date && r.due_date < today;
              return (
                <li key={r.id}>
                  <Link
                    href={requestHref(r.id)}
                    className={cx(
                      'block rounded-2xl bg-white p-4 shadow-sm ring-1 transition hover:ring-brand-500 active:scale-[0.99]',
                      r.status === 'redo' ? 'ring-red-300' : 'ring-black/5',
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-lg font-medium text-brand-900">
                          {requestTitle(r.document_types, r)}
                        </p>
                        {r.business_name && r.business_name !== active.name ? (
                          <p className="text-sm text-neutral-600">For {r.business_name}</p>
                        ) : null}
                        {r.due_date ? (
                          <p
                            className={cx(
                              'mt-1 text-sm',
                              overdue ? 'font-medium text-red-700' : 'text-neutral-600',
                            )}
                          >
                            {overdue ? 'Past due' : 'Due'} {formatDate(r.due_date)}
                          </p>
                        ) : null}
                        {r.status === 'redo' && r.redo_note ? (
                          <p className="mt-2 rounded-lg bg-red-50 p-2 text-sm text-red-900">
                            {r.redo_note}
                          </p>
                        ) : null}
                      </div>
                      <Badge tone={REQUEST_STATUS[r.status].tone}>
                        {REQUEST_STATUS[r.status].client}
                      </Badge>
                    </div>
                    <p className="mt-3 text-sm font-medium text-brand-700">
                      {r.document_types?.kind === 'form'
                        ? 'Fill in this form →'
                        : 'Send this document →'}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {received.length ? (
        <section aria-labelledby="received-heading" className="space-y-3">
          <h2
            id="received-heading"
            className="text-sm font-semibold tracking-wide text-neutral-600 uppercase"
          >
            Received
          </h2>
          <ul className="space-y-2">
            {received.map((r) => (
              <li key={r.id}>
                <Link
                  href={requestHref(r.id)}
                  className="flex items-center justify-between gap-3 rounded-2xl bg-white/70 px-4 py-3 ring-1 ring-black/5 hover:bg-white"
                >
                  <span className="flex items-center gap-2">
                    <span aria-hidden="true" className="text-sage-700">
                      ✓
                    </span>
                    <span>{requestTitle(r.document_types, r)}</span>
                  </span>
                  <Badge tone={REQUEST_STATUS[r.status].tone}>
                    {REQUEST_STATUS[r.status].client}
                  </Badge>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
