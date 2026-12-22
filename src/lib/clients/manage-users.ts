import 'server-only';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { ClientUserRole } from '@/lib/db/types';
import { serviceSupabase } from '@/lib/supabase/admin';
import { log } from '@/lib/log';
import { ensureAuthUser, setSignInBlocked } from './auth-user';

/**
 * Adding, removing and resetting approved users. Each row is one person's access to one
 * account (a household or a business); one person may have several rows, all sharing one
 * sign-in. Callers check who may do it (an admin, or the account's main contact for their
 * own account) before calling these.
 */

export const personSchema = z.object({
  first_name: z.string().trim().min(1, 'Enter a first name.').max(100),
  last_name: z.string().trim().max(100).default(''),
  email: z
    .email('Enter a valid email address.')
    .max(254)
    .transform((v) => v.trim().toLowerCase()),
});
export type PersonInput = z.infer<typeof personSchema>;

export const personNameSchema = personSchema.pick({ first_name: true, last_name: true });
export type PersonName = z.infer<typeof personNameSchema>;

export type ManageResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'email_taken' | 'not_found' | 'is_primary' | 'failed' };

export interface ApprovedUser {
  id: string;
  client_id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: ClientUserRole;
  status: 'invited' | 'active' | 'removed';
  invited_at: string | null;
  last_login_at: string | null;
  last_login_method: string | null;
  password_set_at: string | null;
}

export async function listApprovedUsers(clientId: string): Promise<ApprovedUser[]> {
  const { data } = await serviceSupabase()
    .from('client_users')
    .select(
      'id, client_id, email, first_name, last_name, role, status, invited_at, last_login_at, last_login_method, password_set_at',
    )
    .eq('client_id', clientId)
    .neq('status', 'removed')
    .order('role', { ascending: false })
    .order('created_at');
  return (data ?? []) as ApprovedUser[];
}

export async function getApprovedUser(userId: string): Promise<ApprovedUser | null> {
  const { data } = await serviceSupabase()
    .from('client_users')
    .select(
      'id, client_id, email, first_name, last_name, role, status, invited_at, last_login_at, last_login_method, password_set_at',
    )
    .eq('id', userId)
    .neq('status', 'removed')
    .maybeSingle();
  return (data as ApprovedUser | null) ?? null;
}

/**
 * Gives a person access to one account. Someone who can already sign in for another account
 * (the owner adding a business, a spouse on the household) keeps their one sign-in: the new
 * access uses it, and they are active right away if they have signed in before.
 */
export async function addApprovedUser(opts: {
  clientId: string;
  person: PersonInput;
  role?: ClientUserRole;
  addedByAdmin?: string | null;
  addedByUser?: string | null;
}): Promise<ManageResult> {
  const db = serviceSupabase();
  const { data: existing } = await db
    .from('client_users')
    .select('id, client_id, status, auth_user_id, password_set_at')
    .eq('email', opts.person.email)
    .neq('status', 'removed');
  const rows = existing ?? [];
  if (rows.some((r) => r.client_id === opts.clientId)) return { ok: false, reason: 'email_taken' };

  let authUserId = rows.find((r) => r.auth_user_id)?.auth_user_id ?? null;
  try {
    if (!authUserId) {
      authUserId = await ensureAuthUser(opts.person.email);
      if (rows.length) {
        // Older rows without a sign-in get the same one, so the person has exactly one.
        const { error } = await db
          .from('client_users')
          .update({ auth_user_id: authUserId })
          .eq('email', opts.person.email)
          .neq('status', 'removed');
        if (error) throw error;
      }
    }
    await setSignInBlocked(authUserId, false);
  } catch (err) {
    log.error('client_user.auth_user_failed', { reason: (err as Error).name });
    return { ok: false, reason: 'failed' };
  }
  const passwordSetAt =
    rows
      .map((r) => r.password_set_at)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;
  const { data, error } = await db
    .from('client_users')
    .insert({
      client_id: opts.clientId,
      email: opts.person.email,
      first_name: opts.person.first_name,
      last_name: opts.person.last_name,
      role: opts.role ?? 'member',
      status: rows.some((r) => r.status === 'active') ? 'active' : 'invited',
      auth_user_id: authUserId,
      password_set_at: passwordSetAt,
      added_by_admin: opts.addedByAdmin ?? null,
      added_by_user: opts.addedByUser ?? null,
    })
    .select('id')
    .single();
  if (error || !data) {
    log.error('client_user.insert_failed', { reason: error?.code ?? 'unknown' });
    return { ok: false, reason: error?.code === '23505' ? 'email_taken' : 'failed' };
  }
  return { ok: true, userId: data.id };
}

/**
 * Takes away a person's access to one account. If that was their last account, their
 * sign-in account is deleted too, which ends every session and removes their password,
 * passkeys and authenticator apps. The main contact cannot be removed; make someone else
 * the main contact first.
 */
export async function removeApprovedUser(userId: string): Promise<ManageResult> {
  const db = serviceSupabase();
  const { data: user } = await db
    .from('client_users')
    .select('id, email, role, auth_user_id')
    .eq('id', userId)
    .neq('status', 'removed')
    .maybeSingle();
  if (!user) return { ok: false, reason: 'not_found' };
  if (user.role === 'primary') return { ok: false, reason: 'is_primary' };
  const { error } = await db
    .from('client_users')
    .update({ status: 'removed', removed_at: new Date().toISOString(), auth_user_id: null })
    .eq('id', userId);
  if (error) return { ok: false, reason: 'failed' };
  const { count } = await db
    .from('client_users')
    .select('id', { count: 'exact', head: true })
    .eq('email', user.email)
    .neq('status', 'removed');
  if (!count && user.auth_user_id) await deleteAuthUser(user.auth_user_id);
  return { ok: true, userId };
}

/**
 * Starts this person's sign-in over: ends every session and removes their password,
 * passkeys and authenticator apps (for a lost phone, or a suspected compromise). They set up
 * again with an emailed code. Applies to the person, so to every account they can see.
 */
export async function resetApprovedUserSignIn(userId: string): Promise<ManageResult> {
  const db = serviceSupabase();
  const { data: user } = await db
    .from('client_users')
    .select('id, email, auth_user_id')
    .eq('id', userId)
    .neq('status', 'removed')
    .maybeSingle();
  if (!user) return { ok: false, reason: 'not_found' };
  if (user.auth_user_id) await deleteAuthUser(user.auth_user_id);
  let authUserId: string;
  try {
    authUserId = await ensureAuthUser(user.email);
  } catch (err) {
    log.error('client_user.auth_user_failed', { reason: (err as Error).name });
    return { ok: false, reason: 'failed' };
  }
  const { error } = await db
    .from('client_users')
    .update({ auth_user_id: authUserId, password_set_at: null })
    .eq('email', user.email)
    .neq('status', 'removed');
  return error ? { ok: false, reason: 'failed' } : { ok: true, userId };
}

/**
 * Corrects a person's name. It belongs to the person, so every account they can see gets it.
 * Their email, sign-in, role and access stay as they are.
 */
export async function renameApprovedUser(userId: string, name: PersonName): Promise<ManageResult> {
  const user = await getApprovedUser(userId);
  if (!user) return { ok: false, reason: 'not_found' };
  const { error } = await serviceSupabase()
    .from('client_users')
    .update({ first_name: name.first_name, last_name: name.last_name })
    .eq('email', user.email)
    .neq('status', 'removed');
  return error ? { ok: false, reason: 'failed' } : { ok: true, userId };
}

/**
 * After a client's profile name changes: the person who signs in with the client's email gets
 * the new name too, but only where they still had the old one. Someone named differently from
 * the profile (say, one spouse on a joint record) keeps their own name.
 */
export async function followProfileName(
  email: string,
  from: PersonName,
  to: PersonName,
): Promise<boolean> {
  const { error } = await serviceSupabase()
    .from('client_users')
    .update({ first_name: to.first_name, last_name: to.last_name })
    .eq('email', email)
    .eq('first_name', from.first_name)
    .eq('last_name', from.last_name)
    .neq('status', 'removed');
  if (error) log.error('client_user.rename_failed', { reason: error.code });
  return !error;
}

/** Makes this approved user the client's main contact (the previous one becomes a member). */
export async function makePrimary(userId: string): Promise<ManageResult> {
  const db = serviceSupabase();
  const { data: user } = await db
    .from('client_users')
    .select('id, client_id, role')
    .eq('id', userId)
    .neq('status', 'removed')
    .maybeSingle();
  if (!user) return { ok: false, reason: 'not_found' };
  if (user.role === 'primary') return { ok: true, userId };
  const demote = await db
    .from('client_users')
    .update({ role: 'member' })
    .eq('client_id', user.client_id)
    .eq('role', 'primary')
    .neq('status', 'removed');
  if (demote.error) return { ok: false, reason: 'failed' };
  const promote = await db.from('client_users').update({ role: 'primary' }).eq('id', userId);
  return promote.error ? { ok: false, reason: 'failed' } : { ok: true, userId };
}

/**
 * Archive / restore an account. Archiving blocks sign-in only for people who have no other
 * account left; someone who also sees another account keeps signing in to that one (row
 * level security already hides the archived account). Restoring lifts the block.
 */
export async function setClientSignInBlocked(clientId: string, blocked: boolean): Promise<void> {
  const db = serviceSupabase();
  const { data } = await db
    .from('client_users')
    .select('email, auth_user_id')
    .eq('client_id', clientId)
    .neq('status', 'removed');
  for (const row of data ?? []) {
    if (!row.auth_user_id) continue;
    if (blocked) {
      const { data: others } = await db
        .from('client_users')
        .select('id, clients!inner(status)')
        .eq('email', row.email)
        .neq('status', 'removed')
        .neq('client_id', clientId)
        .neq('clients.status', 'archived')
        .limit(1);
      if (others?.length) continue;
    }
    await setSignInBlocked(row.auth_user_id, blocked);
  }
}

/** Every current access row for these people, by email (for "who sees what"). */
export async function listAccessByEmail(
  emails: readonly string[],
): Promise<{ id: string; client_id: string; email: string; role: ClientUserRole }[]> {
  if (!emails.length) return [];
  const { data } = await serviceSupabase()
    .from('client_users')
    .select('id, client_id, email, role')
    .in('email', [...new Set(emails)])
    .neq('status', 'removed');
  return data ?? [];
}

async function deleteAuthUser(authUserId: string): Promise<void> {
  const { error } = await serviceSupabase().auth.admin.deleteUser(authUserId);
  if (error && error.status !== 404) {
    log.error('client_user.auth_delete_failed', { reason: error.code ?? 'unknown' });
    // Fall back to blocking sign-in with a random password, so access still ends.
    await serviceSupabase()
      .auth.admin.updateUserById(authUserId, {
        password: randomBytes(32).toString('base64url'),
        ban_duration: '876000h',
      })
      .catch(() => undefined);
  }
}

export const MANAGE_ERRORS: Record<Exclude<ManageResult, { ok: true }>['reason'], string> = {
  email_taken: 'That person already has access to this account.',
  not_found: 'That person was not found.',
  is_primary: 'Make someone else the main contact first.',
  failed: 'Something went wrong. Please try again.',
};
