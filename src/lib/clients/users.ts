import 'server-only';
import type { ClientUserRole } from '@/lib/db/types';
import { serviceSupabase } from '@/lib/supabase/admin';

/**
 * Approved users: the people allowed to sign in (the owner, a spouse, an office manager, a
 * business partner). A person has one access row per account they may see (their household,
 * each business), and all of those rows share one sign-in. Reads here use the service role
 * and are only called after the caller's own identity has been verified.
 */

export interface AccountAccess {
  /** The client_users row: this person's access to this account. */
  id: string;
  client_id: string;
  role: ClientUserRole;
}

export interface SignInUser {
  /**
   * The person's oldest current access row. Used as their ID in the audit log and for
   * sign-in records; per-account work uses the row in `access`.
   */
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  auth_user_id: string;
  /** Latest time the person set a password, on any of their rows. */
  password_set_at: string | null;
  /** 'active' once the person has signed in on any of their accounts. */
  status: 'invited' | 'active';
  /** Every account this person may see that is not archived, oldest access first. */
  access: AccountAccess[];
  /** The person's first account. Sign-in events are recorded against it in the audit log. */
  client_id: string;
}

const COLUMNS =
  'id, client_id, email, first_name, last_name, role, status, auth_user_id, password_set_at, created_at, clients!inner(status)';

interface Row {
  id: string;
  client_id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: ClientUserRole;
  status: 'invited' | 'active' | 'removed';
  auth_user_id: string | null;
  password_set_at: string | null;
  created_at: string;
  clients: { status: string } | { status: string }[] | null;
}

/** Folds a person's current access rows into one sign-in user, or null if none is usable. */
export function personFromRows(rows: readonly Row[]): SignInUser | null {
  const usable = rows
    .filter((row) => {
      if (row.status === 'removed' || !row.auth_user_id) return false;
      const client = Array.isArray(row.clients) ? row.clients[0] : row.clients;
      return Boolean(client && client.status !== 'archived');
    })
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const first = usable[0];
  if (!first || !first.auth_user_id) return null;
  // Every current row of one person shares one sign-in (the database checks this).
  if (usable.some((r) => r.auth_user_id !== first.auth_user_id)) return null;
  const named = usable.find((r) => r.first_name.trim()) ?? first;
  const passwordSet = usable
    .map((r) => r.password_set_at)
    .filter((v): v is string => Boolean(v))
    .sort()
    .at(-1);
  return {
    id: first.id,
    email: first.email,
    first_name: named.first_name,
    last_name: named.last_name,
    auth_user_id: first.auth_user_id,
    password_set_at: passwordSet ?? null,
    status: usable.some((r) => r.status === 'active') ? 'active' : 'invited',
    access: usable.map((r) => ({ id: r.id, client_id: r.client_id, role: r.role })),
    client_id: first.client_id,
  };
}

/** The person who may sign in with this email, if any. */
export async function findSignInUserByEmail(email: string): Promise<SignInUser | null> {
  const { data } = await serviceSupabase()
    .from('client_users')
    .select(COLUMNS)
    .eq('email', email.trim().toLowerCase())
    .neq('status', 'removed')
    .limit(100);
  return personFromRows((data ?? []) as unknown as Row[]);
}

/** The person behind a verified Supabase user ID, if any. */
export async function findSignInUserByAuthId(authUserId: string): Promise<SignInUser | null> {
  const { data } = await serviceSupabase()
    .from('client_users')
    .select(COLUMNS)
    .eq('auth_user_id', authUserId)
    .neq('status', 'removed')
    .limit(100);
  return personFromRows((data ?? []) as unknown as Row[]);
}

export function displayName(u: { first_name: string; last_name: string; email: string }): string {
  return `${u.first_name} ${u.last_name}`.trim() || u.email;
}
