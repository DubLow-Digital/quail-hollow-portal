'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/admin';
import { audit } from '@/lib/audit';
import { invalid, str, UUID_RE, type ActionState } from '@/lib/actions';
import { firmDateStamp } from '@/lib/naming/filename';
import { subfolderNeedsBusiness } from '@/lib/naming/folders';
import { repeatProblem, ruleFromRow } from '@/lib/recurring/run';
import {
  DUE_CHOICES,
  FREQUENCIES,
  lowestFreeNumber,
  occurrence,
  periodContaining,
  restartPeriod,
  ruleProblems,
  SEND_CHOICES,
  shortDate,
  type ScheduleRule,
} from '@/lib/recurring/schedule';
import { requestMeta } from '@/lib/request-meta';
import { serviceSupabase } from '@/lib/supabase/admin';

/**
 * Repeating requests on the client or business page: create, change, pause, resume and
 * delete a schedule. The daily job (lib/recurring/run.ts) creates the requests.
 */

const dayField = z.union([z.literal(''), z.coerce.number().int().min(1).max(28)]);

const scheduleSchema = z.object({
  client_id: z.string().regex(UUID_RE),
  schedule_id: z.union([z.literal(''), z.string().regex(UUID_RE)]),
  document_type_id: z.string().regex(UUID_RE, 'Choose a document.'),
  frequency: z.enum(FREQUENCIES, { message: 'Choose how often.' }),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date.'),
  day_a: dayField,
  day_b: dayField,
  send: z.enum(SEND_CHOICES.map((c) => c.value) as [string, ...string[]], {
    message: 'Choose when it goes out.',
  }),
  due: z.enum(DUE_CHOICES.map((c) => c.value) as [string, ...string[]], {
    message: 'Choose a due date.',
  }),
  business_name: z.string().trim().max(120),
  note_to_client: z.string().trim().max(1000),
  notify: z.boolean(),
});

export async function saveScheduleAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const parsed = scheduleSchema.safeParse({
    client_id: str(form, 'client_id'),
    schedule_id: str(form, 'schedule_id'),
    document_type_id: str(form, 'document_type_id'),
    frequency: str(form, 'frequency'),
    start_date: str(form, 'start_date'),
    day_a: str(form, 'day_a'),
    day_b: str(form, 'day_b'),
    send: str(form, 'send'),
    due: str(form, 'due'),
    business_name: str(form, 'business_name'),
    note_to_client: str(form, 'note_to_client'),
    notify: form.get('notify') === 'on',
  });
  if (!parsed.success) return invalid(parsed.error);
  const input = parsed.data;

  const send = SEND_CHOICES.find((c) => c.value === input.send)!;
  const due = DUE_CHOICES.find((c) => c.value === input.due)!;
  const usesDayA = input.frequency === 'monthly' || input.frequency === 'semimonthly';
  const rule: ScheduleRule = {
    frequency: input.frequency,
    startDate: input.start_date,
    dayA: usesDayA && input.day_a !== '' ? input.day_a : null,
    dayB: input.frequency === 'semimonthly' && input.day_b !== '' ? input.day_b : null,
    sendAnchor: send.anchor,
    sendOffsetDays: send.offset,
    dueDays: due.days,
  };
  const problems = ruleProblems(rule);
  if (problems.length) return { ok: false, message: problems.join(' ') };

  const db = serviceSupabase();
  const { data: client } = await db
    .from('clients')
    .select('id, status, kind')
    .eq('id', input.client_id)
    .maybeSingle();
  if (!client) return { ok: false, message: 'Unknown client.' };
  if (client.status === 'archived')
    return { ok: false, message: 'Restore this client before setting up repeating requests.' };

  const { data: type } = await db
    .from('document_types')
    .select('id, name, active, kind, form_schema, target_subfolder')
    .eq('id', input.document_type_id)
    .maybeSingle();
  if (!type) return { ok: false, fieldErrors: { document_type_id: 'Choose a document.' } };
  const problem = repeatProblem(type);
  if (problem) return { ok: false, fieldErrors: { document_type_id: problem } };

  // A business account's requests are always for that business; an individual's need a
  // business name when the document files into a business folder.
  const needsBusiness = client.kind !== 'business' && subfolderNeedsBusiness(type.target_subfolder);
  if (needsBusiness && !input.business_name)
    return {
      ok: false,
      fieldErrors: { business_name: `A business name is required for ${type.name}.` },
    };
  const businessName = needsBusiness ? input.business_name : null;

  const { data: existing } = input.schedule_id
    ? await db
        .from('request_schedules')
        .select(
          'id, client_id, document_type_id, seq, frequency, start_date, day_a, day_b, send_anchor, send_offset_days, due_days, active, next_period_start',
        )
        .eq('id', input.schedule_id)
        .maybeSingle()
    : { data: null };
  if (input.schedule_id && (!existing || existing.client_id !== client.id))
    return { ok: false, message: 'That repeating request no longer exists.' };

  // An account may repeat the same document more than once (two payroll forms, say). Each
  // has its own number, shown when there are several: "Payroll Form 1", "Payroll Form 2".
  const { data: siblingRows } = await db
    .from('request_schedules')
    .select('id, seq')
    .eq('client_id', client.id)
    .eq('document_type_id', type.id);
  const siblings = (siblingRows ?? []).filter((t) => t.id !== input.schedule_id);
  let seq = existing && existing.document_type_id === type.id ? existing.seq : null;
  if (seq === null) {
    seq = lowestFreeNumber(siblings.map((t) => t.seq));
    if (seq === null)
      return {
        ok: false,
        fieldErrors: { document_type_id: `${type.name} already repeats too many times here.` },
      };
  }

  const today = firmDateStamp(new Date());
  const timingChanged = !existing || JSON.stringify(ruleFromRow(existing)) !== JSON.stringify(rule);
  let nextStart = existing?.next_period_start ?? '';
  if (timingChanged) {
    // Continue after the last period this schedule already asked for (never ask twice).
    const lastEnd = existing ? await lastPeriodEnd(existing.id) : null;
    nextStart = restartPeriod(rule, today, lastEnd).start;
  }

  const row = {
    client_id: client.id,
    document_type_id: type.id,
    frequency: rule.frequency,
    start_date: rule.startDate,
    day_a: rule.dayA,
    day_b: rule.dayB,
    send_anchor: rule.sendAnchor,
    send_offset_days: rule.sendOffsetDays,
    due_days: rule.dueDays,
    business_name: businessName,
    note_to_client: input.note_to_client || null,
    notify: input.notify,
    next_period_start: nextStart,
    seq,
  };

  // Two people adding one at the same moment could pick the same number.
  const saveError = (code: string | undefined): ActionState => ({
    ok: false,
    message:
      code === '23505'
        ? 'Someone just added another one for this document. Please try again.'
        : 'Could not save. Please try again.',
  });
  let scheduleId: string;
  if (existing) {
    const { error } = await db.from('request_schedules').update(row).eq('id', existing.id);
    if (error) return saveError(error.code);
    scheduleId = existing.id;
  } else {
    const { data: created, error } = await db
      .from('request_schedules')
      .insert({ ...row, created_by: admin.aid })
      .select('id')
      .single();
    if (error || !created) return saveError(error?.code);
    scheduleId = created.id;
  }

  // Now numbered: the others' open requests take their numbers too, so the checklist reads
  // "Payroll Form 1" and "Payroll Form 2". Requests already sent in keep their names.
  if (siblings.length) {
    for (const numbered of [...siblings, { id: scheduleId, seq }]) {
      await db
        .from('document_requests')
        .update({ series: numbered.seq })
        .eq('schedule_id', numbered.id)
        .is('series', null)
        .in('status', ['requested', 'redo']);
    }
  }

  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: existing ? 'schedule.updated' : 'schedule.created',
    targetType: 'schedule',
    targetId: scheduleId,
    metadata: { client_id: client.id, frequency: rule.frequency, number: seq },
    meta: await requestMeta(),
  });
  revalidatePath(`/admin/clients/${client.id}`);

  const paused = existing && !existing.active;
  const saved = siblings.length ? `Saved as ${type.name} ${seq}.` : 'Saved.';
  return {
    ok: true,
    message: paused
      ? `${saved} This repeating request is paused; resume it to start sending again.`
      : `${saved} The next request goes out ${shortDate(sendDateOf(rule, nextStart))}.`,
  };
}

/** Pause or resume. Resuming starts with the next period that has not gone out yet. */
export async function setScheduleActiveAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  const admin = await requireAdmin();
  const id = str(form, 'schedule_id');
  const active = str(form, 'active') === 'true';
  if (!UUID_RE.test(id)) return { ok: false, message: 'Unknown repeating request.' };
  const db = serviceSupabase();
  const { data: s } = await db
    .from('request_schedules')
    .select(
      'id, client_id, frequency, start_date, day_a, day_b, send_anchor, send_offset_days, due_days, active, next_period_start, clients(status)',
    )
    .eq('id', id)
    .maybeSingle();
  if (!s) return { ok: false, message: 'That repeating request no longer exists.' };
  if (s.active === active) return { ok: true, message: active ? 'Already on.' : 'Already paused.' };
  if (active && s.clients?.status === 'archived')
    return { ok: false, message: 'Restore this client before resuming.' };

  const update: { active: boolean; next_period_start?: string } = { active };
  let message = 'Paused. No new requests will go out until you resume it.';
  if (active) {
    // No catching up on periods missed while paused.
    const rule = ruleFromRow(s);
    const today = firmDateStamp(new Date());
    const start = restartPeriod(rule, today, await lastPeriodEnd(s.id)).start;
    update.next_period_start = start;
    message = `Resumed. The next request goes out ${shortDate(sendDateOf(rule, start))}.`;
  }
  const { error } = await db.from('request_schedules').update(update).eq('id', s.id);
  if (error) return { ok: false, message: 'Could not save. Please try again.' };
  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: active ? 'schedule.resumed' : 'schedule.paused',
    targetType: 'schedule',
    targetId: s.id,
    metadata: { client_id: s.client_id },
    meta: await requestMeta(),
  });
  revalidatePath(`/admin/clients/${s.client_id}`);
  return { ok: true, message };
}

/** Stops it for good. Requests it already created stay as they are. */
export async function deleteScheduleAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  const admin = await requireAdmin();
  const id = str(form, 'schedule_id');
  if (!UUID_RE.test(id)) return { ok: false, message: 'Unknown repeating request.' };
  const db = serviceSupabase();
  const { data: s } = await db
    .from('request_schedules')
    .select('id, client_id')
    .eq('id', id)
    .maybeSingle();
  if (!s) return { ok: false, message: 'That repeating request no longer exists.' };
  const { error } = await db.from('request_schedules').delete().eq('id', s.id);
  if (error) return { ok: false, message: 'Could not delete. Please try again.' };
  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: 'schedule.deleted',
    targetType: 'schedule',
    targetId: s.id,
    metadata: { client_id: s.client_id },
    meta: await requestMeta(),
  });
  revalidatePath(`/admin/clients/${s.client_id}`);
  return { ok: true, message: 'Deleted. Requests already sent are unchanged.' };
}

async function lastPeriodEnd(scheduleId: string): Promise<string | null> {
  const { data } = await serviceSupabase()
    .from('document_requests')
    .select('period_end')
    .eq('schedule_id', scheduleId)
    .not('period_end', 'is', null)
    .order('period_end', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.period_end ?? null;
}

/** When the request for the period that starts on `periodStart` goes out. */
function sendDateOf(rule: ScheduleRule, periodStart: string): string {
  return occurrence(rule, periodContaining(rule, periodStart)).sendDate;
}
