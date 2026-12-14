import 'server-only';
import { serviceSupabase } from '@/lib/supabase/admin';
import { UUID_RE } from '@/lib/actions';
import { accountName } from './accounts';

/** The kinds of business an account can be (an individual client is 'individual'). */
export const BUSINESS_ENTITY_VALUES = ['schedule_c', '1120s', '1065', 'other'] as const;

/** The household and its businesses (not archived), in display order. */
export async function familyAccounts(householdId: string) {
  if (!UUID_RE.test(householdId)) return [];
  const { data } = await serviceSupabase()
    .from('clients')
    .select('id, kind, first_name, last_name, business_name, status, parent_client_id')
    .or(`id.eq.${householdId},parent_client_id.eq.${householdId}`)
    .neq('status', 'archived');
  const list = (data ?? []).map((c) => ({ ...c, name: accountName(c) }));
  return [
    ...list.filter((c) => c.id === householdId),
    ...list
      .filter((c) => c.id !== householdId)
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })),
  ];
}

/**
 * Everything the admin's family view needs: the household and its businesses, what is still
 * needed on each, and who can see which (people matched by email, one sign-in each).
 */
export async function familyOverview(householdId: string) {
  const accounts = await familyAccounts(householdId);
  if (!accounts.length || accounts[0]!.kind !== 'individual') return null;
  const ids = accounts.map((a) => a.id);
  const db = serviceSupabase();
  const [{ data: rows }, { data: open }] = await Promise.all([
    db
      .from('client_users')
      .select('client_id, email, first_name, last_name, role, created_at')
      .in('client_id', ids)
      .neq('status', 'removed')
      .order('created_at'),
    db
      .from('document_requests')
      .select('client_id')
      .in('client_id', ids)
      .in('status', ['requested', 'redo']),
  ]);
  const outstanding: Record<string, number> = {};
  for (const r of open ?? []) outstanding[r.client_id] = (outstanding[r.client_id] ?? 0) + 1;

  const people = new Map<
    string,
    { email: string; name: string; access: Record<string, 'primary' | 'member'> }
  >();
  for (const r of rows ?? []) {
    const person = people.get(r.email) ?? {
      email: r.email,
      name: `${r.first_name} ${r.last_name}`.trim() || r.email,
      access: {},
    };
    person.access[r.client_id] = r.role;
    people.set(r.email, person);
  }
  const list = [...people.values()];
  return {
    accounts,
    outstanding,
    people: list,
    // Changes whenever who-sees-what changes.
    version: list.map((p) => `${p.email}:${Object.entries(p.access).sort().join(',')}`).join(';'),
  };
}
