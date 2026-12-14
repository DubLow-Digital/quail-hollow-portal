'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/admin';
import { audit } from '@/lib/audit';
import { invalid, str, strs, UUID_RE, type ActionState } from '@/lib/actions';
import { MANAGE_ERRORS, addApprovedUser, removeApprovedUser } from '@/lib/clients/manage-users';
import { BUSINESS_ENTITY_VALUES, familyAccounts } from '@/lib/clients/family';
import { requestMeta } from '@/lib/request-meta';
import { serviceSupabase } from '@/lib/supabase/admin';
import { log } from '@/lib/log';

/**
 * Businesses as their own accounts, filed under an individual client, and "who sees what"
 * across a family's accounts. Admin only.
 */

const businessSchema = z.object({
  business_name: z
    .string()
    .trim()
    .min(1, 'Enter the business name.')
    .max(120, 'Use 120 characters or fewer.'),
  entity_type: z.enum(BUSINESS_ENTITY_VALUES, { error: 'Choose the kind of business.' }),
  phone: z
    .string()
    .trim()
    .max(30)
    .regex(/^[0-9+().\-\s]*$/, 'Use digits and + ( ) - only.')
    .transform((v) => v || null),
});

function readBusinessForm(form: FormData) {
  return businessSchema.safeParse({
    business_name: str(form, 'business_name'),
    entity_type: str(form, 'entity_type'),
    phone: str(form, 'phone'),
  });
}

/**
 * Adds a business under an individual client. Its contact details start as the client's.
 * The people ticked get access to it; the client's main contact (if ticked) becomes the
 * business's main contact.
 */
export async function createBusinessAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  const admin = await requireAdmin();
  const parentId = str(form, 'parent_client_id');
  if (!UUID_RE.test(parentId)) return { ok: false, message: 'Unknown client.' };
  const parsed = readBusinessForm(form);
  if (!parsed.success) return invalid(parsed.error);
  const db = serviceSupabase();

  const { data: parent } = await db
    .from('clients')
    .select('id, kind, first_name, last_name, email, status')
    .eq('id', parentId)
    .maybeSingle();
  if (!parent || parent.kind !== 'individual')
    return { ok: false, message: 'Businesses are added to an individual client.' };
  if (parent.status === 'archived')
    return { ok: false, message: 'Restore this client before adding a business.' };

  const { data: dupe } = await db
    .from('clients')
    .select('id, business_name')
    .eq('parent_client_id', parentId)
    .neq('status', 'archived');
  const wanted = parsed.data.business_name.toLowerCase();
  if ((dupe ?? []).some((b) => (b.business_name ?? '').trim().toLowerCase() === wanted))
    return {
      ok: false,
      fieldErrors: { business_name: 'This client already has a business with that name.' },
    };

  const { data: people } = await db
    .from('client_users')
    .select('id, email, first_name, last_name, role')
    .eq('client_id', parentId)
    .neq('status', 'removed');
  const ticked = new Set(strs(form, 'access'));
  const chosen = (people ?? []).filter((p) => ticked.has(p.id));

  const { data: created, error } = await db
    .from('clients')
    .insert({
      kind: 'business',
      business_name: parsed.data.business_name,
      parent_client_id: parentId,
      entity_types: [parsed.data.entity_type],
      phone: parsed.data.phone,
      first_name: parent.first_name,
      last_name: parent.last_name,
      email: parent.email,
      status: 'invited',
    })
    .select('id')
    .single();
  if (error || !created) {
    log.error('business.insert_failed', { reason: error?.code ?? 'unknown' });
    return { ok: false, message: 'Could not save the business. Please try again.' };
  }

  // The household's main contact runs the business too, unless only others were ticked.
  const ordered = [...chosen].sort((a, b) =>
    a.role === b.role ? 0 : a.role === 'primary' ? -1 : 1,
  );
  let failed = 0;
  for (const [i, p] of ordered.entries()) {
    const result = await addApprovedUser({
      clientId: created.id,
      person: { first_name: p.first_name, last_name: p.last_name, email: p.email },
      role: i === 0 ? 'primary' : 'member',
      addedByAdmin: admin.aid,
    });
    if (!result.ok) {
      failed++;
      continue;
    }
    await audit({
      actorType: 'admin',
      actorId: admin.aid,
      action: 'client_user.added',
      targetType: 'client_user',
      targetId: result.userId,
      metadata: { client: created.id },
      meta: await requestMeta(),
    });
  }

  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: 'client.business_created',
    targetType: 'client',
    targetId: created.id,
    metadata: { parent: parentId, people: ordered.length - failed },
    meta: await requestMeta(),
  });
  revalidatePath(`/admin/clients/${parentId}`);
  redirect(`/admin/clients/${created.id}?business_created=1${failed ? '&access_failed=1' : ''}`);
}

export async function updateBusinessAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  const admin = await requireAdmin();
  const clientId = str(form, 'client_id');
  if (!UUID_RE.test(clientId)) return { ok: false, message: 'Unknown business.' };
  const parsed = readBusinessForm(form);
  if (!parsed.success) return invalid(parsed.error);
  const db = serviceSupabase();
  const { data: current } = await db
    .from('clients')
    .select('id, kind, parent_client_id')
    .eq('id', clientId)
    .maybeSingle();
  if (!current || current.kind !== 'business') return { ok: false, message: 'Unknown business.' };

  if (current.parent_client_id) {
    const { data: siblings } = await db
      .from('clients')
      .select('id, business_name')
      .eq('parent_client_id', current.parent_client_id)
      .neq('id', clientId)
      .neq('status', 'archived');
    const wanted = parsed.data.business_name.toLowerCase();
    if ((siblings ?? []).some((b) => (b.business_name ?? '').trim().toLowerCase() === wanted))
      return {
        ok: false,
        fieldErrors: { business_name: 'This client already has a business with that name.' },
      };
  }

  const { error } = await db
    .from('clients')
    .update({
      business_name: parsed.data.business_name,
      entity_types: [parsed.data.entity_type],
      phone: parsed.data.phone,
    })
    .eq('id', clientId);
  if (error) return { ok: false, message: 'Could not save changes. Please try again.' };
  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: 'client.updated',
    targetType: 'client',
    targetId: clientId,
    meta: await requestMeta(),
  });
  revalidatePath(`/admin/clients/${clientId}`);
  return { ok: true, message: 'Saved.' };
}

/**
 * "Who sees what" for a family: each person (by email) against the household and each of
 * its businesses. Ticking gives access; unticking takes it away. Someone's last access going
 * away ends their sign-in. A main contact is never removed this way.
 */
export async function saveAccessAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const householdId = str(form, 'household_id');
  if (!UUID_RE.test(householdId)) return { ok: false, message: 'Unknown client.' };
  const db = serviceSupabase();
  const accounts = await familyAccounts(householdId);
  if (!accounts.length || accounts[0]!.id !== householdId || accounts[0]!.kind !== 'individual')
    return { ok: false, message: 'Unknown client.' };
  const accountIds = accounts.map((a) => a.id);

  const { data: rowsData } = await db
    .from('client_users')
    .select('id, client_id, email, first_name, last_name, role')
    .in('client_id', accountIds)
    .neq('status', 'removed');
  const rows = rowsData ?? [];
  const people = new Map<string, { first_name: string; last_name: string }>();
  for (const r of rows) if (!people.has(r.email)) people.set(r.email, r);

  // Checkbox names: "access" with value "<accountId>|<email>". Only this family's accounts
  // and people already on one of them count; anything else is ignored.
  const wanted = new Set(
    strs(form, 'access').filter((v) => {
      const [account, email] = v.split('|');
      return Boolean(account && email && accountIds.includes(account) && people.has(email));
    }),
  );

  const meta = await requestMeta();
  const problems: string[] = [];
  let added = 0;
  let removed = 0;
  for (const [email, person] of people) {
    for (const account of accounts) {
      const key = `${account.id}|${email}`;
      const row = rows.find((r) => r.client_id === account.id && r.email === email);
      const name = `${person.first_name} ${person.last_name}`.trim() || email;
      if (wanted.has(key) && !row) {
        const result = await addApprovedUser({
          clientId: account.id,
          person: { first_name: person.first_name, last_name: person.last_name, email },
          addedByAdmin: admin.aid,
        });
        if (!result.ok) {
          problems.push(`${name} could not be added to ${account.name}.`);
          continue;
        }
        added++;
        await audit({
          actorType: 'admin',
          actorId: admin.aid,
          action: 'client_user.added',
          targetType: 'client_user',
          targetId: result.userId,
          metadata: { client: account.id },
          meta,
        });
      } else if (!wanted.has(key) && row) {
        if (row.role === 'primary') {
          problems.push(
            `${name} is the main contact for ${account.name}. Make someone else the main contact first.`,
          );
          continue;
        }
        const result = await removeApprovedUser(row.id);
        if (!result.ok) {
          problems.push(`${name}: ${MANAGE_ERRORS[result.reason]}`);
          continue;
        }
        removed++;
        await audit({
          actorType: 'admin',
          actorId: admin.aid,
          action: 'client_user.removed',
          targetType: 'client_user',
          targetId: row.id,
          metadata: { client: account.id },
          meta,
        });
      }
    }
  }
  for (const a of accounts) revalidatePath(`/admin/clients/${a.id}`);
  const summary =
    added || removed
      ? `Saved: ${added} added, ${removed} removed.`
      : problems.length
        ? 'Nothing changed.'
        : 'No changes to save.';
  return problems.length
    ? { ok: false, message: `${summary} ${problems.join(' ')}` }
    : { ok: true, message: summary };
}
