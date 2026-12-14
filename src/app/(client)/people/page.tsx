import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requireClient } from '@/lib/auth/client';
import { listApprovedUsers } from '@/lib/clients/manage-users';
import { PeopleList } from '@/components/people/people-list';
import { AddPersonForm } from '@/components/people/add-person-form';
import { Alert } from '@/components/ui';
import { addPersonAction, invitePersonAction, removePersonAction } from './actions';

export const metadata = { title: 'People' };

/**
 * The main contact of an account sees and manages who else may sign in and send documents
 * for it. A person who is the main contact of several accounts picks one at a time.
 */
export default async function PeoplePage({
  searchParams,
}: {
  searchParams: Promise<{ removed?: string; account?: string }>;
}) {
  const { removed, account } = await searchParams;
  const managed = (await requireClient()).accounts.filter((a) => a.role === 'primary');
  if (managed.length === 0) redirect('/');
  const wanted = managed.find((a) => a.id === account) ?? managed[0]!;
  const ctx = await requireClient({ account: wanted.id });
  if (ctx.client.id !== wanted.id || ctx.user.role !== 'primary') redirect('/');
  const people = await listApprovedUsers(ctx.client.id);
  const isBusiness = ctx.client.kind === 'business';
  const hidden = { account: ctx.client.id };

  return (
    <div className="space-y-6">
      <div>
        <Link
          href={`/?account=${ctx.client.id}`}
          prefetch={false}
          className="text-sm font-medium text-brand-700 underline"
        >
          Back to my documents
        </Link>
        <h1 className="mt-3 font-serif text-2xl font-semibold text-brand-900">
          People who can send documents
        </h1>
        <p className="mt-2 text-neutral-700">
          {isBusiness
            ? `Add anyone who helps with ${ctx.client.name}'s paperwork, such as a business partner or bookkeeper. Each person signs in with their own email and sees every document we have asked ${ctx.client.name} for.`
            : 'Add anyone who helps with your paperwork, such as an office manager or your spouse. Each person signs in with their own email and sees every document we have asked you for.'}
        </p>
      </div>

      {managed.length > 1 ? (
        <nav aria-label="Choose an account" className="flex flex-wrap gap-2">
          {managed.map((a) => (
            <Link
              key={a.id}
              href={`/people?account=${a.id}`}
              prefetch={false}
              aria-current={a.id === ctx.client.id ? 'page' : undefined}
              className={
                a.id === ctx.client.id
                  ? 'rounded-full bg-brand-700 px-4 py-2 text-sm font-semibold text-white'
                  : 'rounded-full bg-white px-4 py-2 text-sm font-medium text-brand-800 ring-1 ring-brand-200 hover:bg-brand-50'
              }
            >
              {a.name}
            </Link>
          ))}
        </nav>
      ) : null}

      {removed ? <Alert tone="success">Removed. They no longer see this account.</Alert> : null}

      <section className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-black/5">
        {managed.length > 1 ? (
          <h2 className="mb-3 text-lg font-semibold text-brand-900">{ctx.client.name}</h2>
        ) : null}
        <PeopleList
          people={people}
          selfId={ctx.user.id}
          hidden={hidden}
          actions={{ invite: invitePersonAction, remove: removePersonAction }}
        />
      </section>

      <section className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-black/5">
        <h2 className="text-lg font-semibold text-brand-900">Add someone</h2>
        <p className="mt-1 mb-4 text-sm text-neutral-600">
          They will get an email with a link to the portal and simple sign-in steps.
        </p>
        <AddPersonForm action={addPersonAction} hidden={hidden} />
      </section>
    </div>
  );
}
