import 'server-only';
import { audit } from '@/lib/audit';
import type { Json } from '@/lib/db/types';
import { parseFormSchema, prefillTables } from '@/lib/forms/schema';
import { log } from '@/lib/log';
import { firmDateStamp } from '@/lib/naming/filename';
import { subfolderNeedsBusiness } from '@/lib/naming/folders';
import { notifyDocumentsRequested } from '@/lib/requests/notify';
import { serviceSupabase } from '@/lib/supabase/admin';
import { addDays, dueOccurrences, LIMITS, type Occurrence, type ScheduleRule } from './schedule';

/**
 * The daily job behind repeating requests. For every active schedule whose next request is
 * due (its send date is today or earlier in the firm's time zone) it creates that period's
 * request, moves the schedule on to the next period and, when the schedule says so, emails
 * the client once with everything created for them in this run.
 *
 * Safe to run more than once a day: each schedule has at most one request per period (a
 * unique index), and the schedule only moves on if nobody else moved it first.
 */

export interface RunSummary {
  /** Schedules that had a request due. */
  due: number;
  created: number;
  /** Periods skipped because the account is archived or the document type is off. */
  skipped: number;
  emailed: number;
  failed: number;
}

/** Why a document type cannot repeat, or null if it can. Shared with the admin form. */
export function repeatProblem(type: {
  active: boolean;
  kind: string;
  form_schema: Json | null;
}): string | null {
  if (!type.active) return 'This document type is turned off.';
  if (type.kind !== 'form') return null;
  const parsed = parseFormSchema(type.form_schema);
  if (!parsed.ok) return 'This form needs fixing before it can be sent.';
  const needsRows = prefillTables(parsed.schema).some((t) => !t.allowAddRows);
  return needsRows
    ? 'This form needs rows filled in by the office each time, so it cannot repeat on its own.'
    : null;
}

export function ruleFromRow(row: {
  frequency: ScheduleRule['frequency'];
  start_date: string;
  day_a: number | null;
  day_b: number | null;
  send_anchor: ScheduleRule['sendAnchor'];
  send_offset_days: number;
  due_days: number | null;
}): ScheduleRule {
  return {
    frequency: row.frequency,
    startDate: row.start_date,
    dayA: row.day_a,
    dayB: row.day_b,
    sendAnchor: row.send_anchor,
    sendOffsetDays: row.send_offset_days,
    dueDays: row.due_days,
  };
}

const BATCH = 500;

export async function runRecurringRequests(now = new Date()): Promise<RunSummary> {
  const db = serviceSupabase();
  const today = firmDateStamp(now);
  const summary: RunSummary = { due: 0, created: 0, skipped: 0, emailed: 0, failed: 0 };

  // A request can go out up to 14 days before its period starts, so look that far ahead.
  const horizon = addDays(today, LIMITS.maxOffset + 1);
  const { data: schedules, error } = await db
    .from('request_schedules')
    .select(
      'id, client_id, document_type_id, seq, frequency, start_date, day_a, day_b, send_anchor, send_offset_days, due_days, business_name, note_to_client, notify, next_period_start, clients(status, kind, business_name, request_schedules(document_type_id)), document_types(active, kind, form_schema, requires_year, target_subfolder)',
    )
    .eq('active', true)
    .lte('next_period_start', horizon)
    .order('next_period_start', { ascending: true })
    .limit(BATCH);
  if (error) {
    log.error('recurring.load_failed', { reason: error.code || 'unknown' });
    throw new Error('Could not load repeating requests.');
  }

  // Created requests per account, emailed once at the end. The note goes in the email only
  // when every request in it has the same one (each request still shows its own note).
  const toEmail = new Map<string, { ids: string[]; notes: Set<string> }>();

  for (const s of schedules ?? []) {
    try {
      const rule = ruleFromRow(s);
      const { due, nextStart } = dueOccurrences(rule, s.next_period_start, today);
      if (due.length === 0) continue;
      summary.due++;

      const client = s.clients;
      const type = s.document_types;
      const usable = client && type && client.status !== 'archived' && repeatProblem(type) === null;

      let createdIds: string[] = [];
      if (usable) {
        const business = subfolderNeedsBusiness(type.target_subfolder)
          ? client.kind === 'business'
            ? client.business_name
            : s.business_name
          : null;
        // Numbered when the account repeats this document more than once ("Payroll Form 2").
        const sameDocument = (client.request_schedules ?? []).filter(
          (x) => x.document_type_id === s.document_type_id,
        ).length;
        const series = sameDocument > 1 ? s.seq : null;
        const rows = due.map((o: Occurrence) => ({
          client_id: s.client_id,
          document_type_id: s.document_type_id,
          // The year a period ends in is the year its documents belong to.
          tax_year: type.requires_year ? Number(o.end.slice(0, 4)) : null,
          business_name: business,
          note_to_client: s.note_to_client,
          due_date: o.dueDate,
          requested_by: null,
          requested_at: now.toISOString(),
          status_changed_at: now.toISOString(),
          schedule_id: s.id,
          period_start: o.start,
          period_end: o.end,
          series,
        }));
        const { data: inserted, error: insertError } = await db
          .from('document_requests')
          .upsert(rows, { onConflict: 'schedule_id,period_start', ignoreDuplicates: true })
          .select('id');
        if (insertError) throw new Error(insertError.code || 'insert_failed');
        createdIds = (inserted ?? []).map((r) => r.id);
      } else {
        summary.skipped += due.length;
      }

      // Move on only from where this run started, so two runs never both move it.
      const { error: moveError } = await db
        .from('request_schedules')
        .update({
          next_period_start: nextStart,
          ...(createdIds.length ? { last_created_at: now.toISOString() } : {}),
        })
        .eq('id', s.id)
        .eq('next_period_start', s.next_period_start);
      if (moveError) throw new Error(moveError.code || 'update_failed');

      summary.created += createdIds.length;
      await Promise.all(
        createdIds.map((id) =>
          audit({
            actorType: 'system',
            actorId: null,
            action: 'request.created',
            targetType: 'request',
            targetId: id,
            metadata: { client_id: s.client_id, schedule_id: s.id },
          }),
        ),
      );
      if (createdIds.length && s.notify) {
        const entry = toEmail.get(s.client_id) ?? { ids: [], notes: new Set<string>() };
        entry.ids.push(...createdIds);
        entry.notes.add(s.note_to_client ?? '');
        toEmail.set(s.client_id, entry);
      }
    } catch (err) {
      summary.failed++;
      log.error('recurring.schedule_failed', {
        reason: err instanceof Error ? err.message.slice(0, 40) : 'unknown',
        scheduleId: s.id,
        clientId: s.client_id,
      });
    }
  }

  for (const [clientId, { ids, notes }] of toEmail) {
    try {
      const note = notes.size === 1 ? [...notes][0] || null : null;
      const ok = await notifyDocumentsRequested(
        { actorType: 'system', actorId: null },
        clientId,
        ids,
        {
          note,
        },
      );
      if (ok) summary.emailed++;
    } catch {
      log.error('recurring.email_failed', { clientId });
    }
  }

  return summary;
}
