import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireAdmin } from '@/lib/auth/admin';
import { viewAsPerson } from '@/lib/clients/view-as';
import { ClientFooter, ClientHeader } from '@/components/client/brand';

export const metadata: Metadata = { title: 'View as', robots: { index: false, follow: false } };

/**
 * The client portal as one person sees it, for an admin, read only. Nothing here can send
 * or change anything: the pages render the same checklist and request details without the
 * upload, form-saving or people controls.
 */
export default async function ViewAsLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ userId: string }>;
}) {
  await requireAdmin();
  const { userId } = await params;
  const person = await viewAsPerson(userId);
  if (!person) notFound();
  const home = person.accounts.find((a) => a.accessId === person.userId) ?? person.accounts[0];
  const exitHref = home ? `/admin/clients/${home.id}` : '/admin/clients';
  const name = `${person.first_name} ${person.last_name}`.trim() || person.email;

  return (
    <div className="min-h-dvh">
      <div
        role="status"
        className="sticky top-0 z-20 bg-amber-100 text-amber-950 ring-1 ring-amber-300"
      >
        <div className="mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
          <p>
            <span className="font-semibold">Viewing as {name}</span> (read only). Nothing here is
            sent or saved.
          </p>
          <Link
            href={exitHref}
            prefetch={false}
            className="flex min-h-9 items-center rounded-lg bg-amber-950 px-3 font-medium text-white hover:bg-amber-900"
          >
            Exit
          </Link>
        </div>
      </div>
      <ClientHeader homeHref={`/admin/view-as/${person.userId}`} />
      <main className="mx-auto max-w-2xl px-4 pt-6">{children}</main>
      <ClientFooter />
    </div>
  );
}
