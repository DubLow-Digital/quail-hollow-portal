import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { appEnv } from '@/lib/env';
import { createUserSupabase } from '@/lib/supabase/server';
import { findSignInUserByAuthId } from '@/lib/clients/users';
import type { ClientKind, ClientUserRole } from '@/lib/db/types';
import { accountName, pickActiveAccount, sortAccounts } from '@/lib/clients/accounts';
import { CLIENT_SESSION_COOKIE, checkClientSession } from './session-policy';

export interface ClientAccount {
  id: string;
  kind: ClientKind;
  first_name: string;
  last_name: string;
  email: string;
  business_name: string | null;
  /** "River Bend Outfitters LLC" or "Jane Smith". */
  name: string;
  /** This person's access row for the account, and their role on it. */
  accessId: string;
  role: ClientUserRole;
}

export interface ClientContext {
  /** Supabase user ID of the person signed in. */
  userId: string;
  /** The person signed in. `id` is their oldest access row (used in the audit log). */
  person: { id: string; first_name: string; last_name: string; email: string };
  /** Every account this person may see: their household and/or businesses. Never empty. */
  accounts: ClientAccount[];
  /** The account shown right now (asked for, else the first). */
  client: ClientAccount;
  /** The person's access row on the account shown right now. */
  user: { id: string; first_name: string; last_name: string; email: string; role: ClientUserRole };
  supabase: Awaited<ReturnType<typeof createUserSupabase>>;
  /**
   * Set when this is a phone signed in from a "continue on your phone" code: the one request
   * it may reach. Null for a full sign-in.
   */
  phoneRequestId: string | null;
}

export interface ClientOptions {
  /** Also accept a phone session (one request only). Callers must then respect phoneRequestId. */
  allowPhone?: boolean;
  /** The account to show, when the person may see it (from ?account=). */
  account?: string | null;
}

/**
 * The signed-in person, or null. Validates the Supabase session with the Auth server, the
 * portal session cookie (full sign-in, idle and absolute limits), and that this person is a
 * current approved user of at least one active account. Data reads through `supabase` are
 * limited by RLS to the person's own accounts, and only after a full sign-in.
 */
export async function getClient(options: ClientOptions = {}): Promise<ClientContext | null> {
  const cookieStore = await cookies();
  const check = checkClientSession(
    appEnv().AUTH_SECRET,
    cookieStore.get(CLIENT_SESSION_COOKIE)?.value,
  );
  if (!check.ok) return null;
  const level = check.session.m;
  if (level !== 'full' && !(level === 'phone' && options.allowPhone)) return null;
  const phoneRequestId = level === 'phone' ? (check.session.rid ?? null) : null;
  if (level === 'phone' && !phoneRequestId) return null;

  const supabase = await createUserSupabase();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user || data.user.id !== check.session.uid) return null;

  const [{ data: rows }, person] = await Promise.all([
    supabase
      .from('clients')
      .select('id, first_name, last_name, email, status, kind, business_name'),
    findSignInUserByAuthId(data.user.id),
  ]);
  if (!person || !rows) return null;
  // Both sides must agree: what row level security returns, and the person's current rows.
  const accounts = sortAccounts(
    rows.flatMap((c): ClientAccount[] => {
      const access = person.access.find((a) => a.client_id === c.id);
      if (!access || c.status === 'archived') return [];
      return [
        {
          id: c.id,
          kind: c.kind,
          first_name: c.first_name,
          last_name: c.last_name,
          email: c.email,
          business_name: c.business_name,
          name: accountName(c),
          accessId: access.id,
          role: access.role,
        },
      ];
    }),
  );
  const client = pickActiveAccount(accounts, options.account);
  if (!client) return null;

  return {
    userId: data.user.id,
    person: {
      id: person.id,
      first_name: person.first_name,
      last_name: person.last_name,
      email: person.email,
    },
    accounts,
    client,
    user: {
      id: client.accessId,
      first_name: person.first_name,
      last_name: person.last_name,
      email: person.email,
      role: client.role,
    },
    supabase,
    phoneRequestId,
  };
}

/** The account (with this person's access) a request or upload belongs to, if they may see it. */
export function accountFor(ctx: ClientContext, clientId: string): ClientAccount | null {
  return ctx.accounts.find((a) => a.id === clientId) ?? null;
}

export async function requireClient(options: ClientOptions = {}): Promise<ClientContext> {
  const ctx = await getClient(options);
  if (!ctx) redirect('/login');
  return ctx;
}

/** Whether this signed-in client may act on this request (a phone session: only its own). */
export function mayUseRequest(ctx: ClientContext, requestId: string): boolean {
  return ctx.phoneRequestId === null || ctx.phoneRequestId === requestId;
}
