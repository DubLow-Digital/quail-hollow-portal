import 'server-only';
import { serviceSupabase } from '@/lib/supabase/admin';
import { UUID_RE } from '@/lib/actions';
import type { ClientKind, ClientUserRole } from '@/lib/db/types';
import { accountName, sortAccounts } from './accounts';

/**
 * The admin's read-only "view as": the person behind one approved-user row and every
 * account they can see, worked out the same way row level security does for their own
 * sign-in (their current rows on accounts that are not archived). Reads use the service
 * role, so every query in the view-as pages filters by these account ids explicitly.
 */

export interface ViewAsAccount {
  id: string;
  kind: ClientKind;
  first_name: string;
  last_name: string;
  business_name: string | null;
  name: string;
  accessId: string;
  role: ClientUserRole;
}

export interface ViewAsPerson {
  /** The approved-user row the admin chose (the audit target). */
  userId: string;
  first_name: string;
  last_name: string;
  email: string;
  accounts: ViewAsAccount[];
}

export async function viewAsPerson(userId: string): Promise<ViewAsPerson | null> {
  if (!UUID_RE.test(userId)) return null;
  const db = serviceSupabase();
  const { data: chosen } = await db
    .from('client_users')
    .select('id, email, first_name, last_name, status')
    .eq('id', userId)
    .maybeSingle();
  if (!chosen || chosen.status === 'removed') return null;

  // One person has one sign-in for all their accounts, so their rows share one email.
  const { data: rows } = await db
    .from('client_users')
    .select(
      'id, role, client_id, clients!inner(id, kind, first_name, last_name, business_name, status)',
    )
    .eq('email', chosen.email)
    .neq('status', 'removed')
    .limit(100);
  const accounts = sortAccounts(
    (rows ?? []).flatMap((r): ViewAsAccount[] => {
      const c = r.clients;
      if (!c || c.status === 'archived') return [];
      return [
        {
          id: c.id,
          kind: c.kind,
          first_name: c.first_name,
          last_name: c.last_name,
          business_name: c.business_name,
          name: accountName(c),
          accessId: r.id,
          role: r.role,
        },
      ];
    }),
  );
  return {
    userId: chosen.id,
    first_name: chosen.first_name,
    last_name: chosen.last_name,
    email: chosen.email,
    accounts,
  };
}
