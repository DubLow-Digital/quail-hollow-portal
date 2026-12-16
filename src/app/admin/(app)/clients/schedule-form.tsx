'use client';

import { useActionState, useState } from 'react';
import type { ActionState } from '@/lib/actions';
import { Field, Input, Select, Textarea } from '@/components/ui';
import { SubmitButton } from '@/components/submit-button';
import { ActionMessage } from '@/components/action-forms';
import {
  describeDue,
  describeFrequency,
  describeSend,
  DUE_CHOICES,
  lowestFreeNumber,
  restartPeriod,
  ruleProblems,
  SEND_CHOICES,
  shortDate,
  periodLabel,
  upcoming,
  type Frequency,
  type ScheduleRule,
} from '@/lib/recurring/schedule';

export interface RepeatableType {
  id: string;
  name: string;
  needsBusiness: boolean;
  /** Why it cannot repeat (for example a form that needs office rows each time). */
  problem: string | null;
}

export interface ScheduleInitial {
  id: string;
  documentTypeId: string;
  /** Its number among this account's repeating requests for the same document. */
  seq: number;
  frequency: Frequency;
  startDate: string;
  dayA: number | null;
  dayB: number | null;
  send: string;
  due: string;
  businessName: string;
  note: string;
  notify: boolean;
  /** The last period already asked for, so the preview starts after it. */
  lastPeriodEnd: string | null;
}

const FREQUENCY_LABELS: Record<Frequency, string> = {
  weekly: 'Every week',
  biweekly: 'Every 2 weeks',
  semimonthly: 'Twice a month',
  monthly: 'Every month',
};

const DAYS = Array.from({ length: 28 }, (_, i) => i + 1);

/**
 * Add or change one repeating request. The preview below the fields shows the next three
 * requests exactly as the daily job will create them.
 */
export function ScheduleForm({
  clientId,
  types,
  today,
  action,
  initial,
  numbersInUse = {},
}: {
  clientId: string;
  types: RepeatableType[];
  today: string;
  action: (prev: ActionState, form: FormData) => Promise<ActionState>;
  initial?: ScheduleInitial;
  /** For each document, the numbers of this account's other repeating requests for it. */
  numbersInUse?: Record<string, number[]>;
}) {
  const [state, formAction] = useActionState(action, { ok: false });
  const errors = state.fieldErrors ?? {};
  const idp = initial ? `s_${initial.id.slice(0, 8)}_` : 'new_';

  const [typeId, setTypeId] = useState(initial?.documentTypeId ?? '');
  const [frequency, setFrequency] = useState<Frequency>(initial?.frequency ?? 'semimonthly');
  const [startDate, setStartDate] = useState(initial?.startDate ?? today);
  const [dayA, setDayA] = useState(initial?.dayA ?? 1);
  const [dayB, setDayB] = useState(initial?.dayB ?? 16);
  const [send, setSend] = useState(initial?.send ?? 'end:0');
  const [due, setDue] = useState(initial?.due ?? '3');

  const type = types.find((t) => t.id === typeId) ?? null;
  const sendChoice = SEND_CHOICES.find((c) => c.value === send) ?? SEND_CHOICES[4]!;
  const dueChoice = DUE_CHOICES.find((c) => c.value === due) ?? DUE_CHOICES[0]!;

  const rule: ScheduleRule = {
    frequency,
    startDate,
    dayA: frequency === 'monthly' || frequency === 'semimonthly' ? dayA : null,
    dayB: frequency === 'semimonthly' ? dayB : null,
    sendAnchor: sendChoice.anchor,
    sendOffsetDays: sendChoice.offset,
    dueDays: dueChoice.days,
  };
  const problems = ruleProblems(rule);
  const preview = problems.length
    ? []
    : upcoming(rule, restartPeriod(rule, today, initial?.lastPeriodEnd ?? null).start, 3);

  const weekly = frequency === 'weekly' || frequency === 'biweekly';

  // Several for the same document are numbered: "Payroll Form 1", "Payroll Form 2".
  const others = (typeId && numbersInUse[typeId]) || [];
  const keepsNumber = initial?.documentTypeId === typeId;
  const number = keepsNumber ? initial!.seq : lowestFreeNumber(others);
  const numberNote =
    type && others.length && number
      ? `${type.name} repeats more than once for this account, so each is numbered. This one ${
          keepsNumber ? 'is' : 'will be'
        } ${type.name} ${number}.`
      : null;

  return (
    <form action={formAction} className="space-y-4" noValidate>
      <input type="hidden" name="client_id" value={clientId} />
      <input type="hidden" name="schedule_id" value={initial?.id ?? ''} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Document" htmlFor={`${idp}type`} error={errors.document_type_id}>
          <Select
            id={`${idp}type`}
            name="document_type_id"
            value={typeId}
            onChange={(e) => setTypeId(e.target.value)}
            required
          >
            <option value="">Choose a document…</option>
            {types.map((t) => (
              <option key={t.id} value={t.id} disabled={Boolean(t.problem)}>
                {t.name}
                {t.problem ? ' (cannot repeat)' : ''}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="How often" htmlFor={`${idp}frequency`} error={errors.frequency}>
          <Select
            id={`${idp}frequency`}
            name="frequency"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value as Frequency)}
          >
            {(Object.keys(FREQUENCY_LABELS) as Frequency[]).map((f) => (
              <option key={f} value={f}>
                {FREQUENCY_LABELS[f]}
              </option>
            ))}
          </Select>
        </Field>

        {weekly ? (
          <Field
            label="First period starts"
            htmlFor={`${idp}start`}
            error={errors.start_date}
            hint="Each period is 7 days from this date (pick a Monday for Monday to Sunday)."
          >
            <Input
              id={`${idp}start`}
              name="start_date"
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </Field>
        ) : (
          <Field
            label="Starting"
            htmlFor={`${idp}start`}
            error={errors.start_date}
            hint="The first request is for the period that includes this date."
          >
            <Input
              id={`${idp}start`}
              name="start_date"
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </Field>
        )}

        {frequency === 'monthly' ? (
          <Field
            label="Each period starts on day"
            htmlFor={`${idp}day_a`}
            error={errors.day_a}
            hint="1 is the calendar month. 16 runs the 16th to the 15th of next month."
          >
            <Select
              id={`${idp}day_a`}
              name="day_a"
              value={dayA}
              onChange={(e) => setDayA(Number(e.target.value))}
            >
              {DAYS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {frequency === 'semimonthly' ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label="First period starts on day" htmlFor={`${idp}day_a`} error={errors.day_a}>
              <Select
                id={`${idp}day_a`}
                name="day_a"
                value={dayA}
                onChange={(e) => setDayA(Number(e.target.value))}
              >
                {DAYS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Second period starts on day" htmlFor={`${idp}day_b`} error={errors.day_b}>
              <Select
                id={`${idp}day_b`}
                name="day_b"
                value={dayB}
                onChange={(e) => setDayB(Number(e.target.value))}
              >
                {DAYS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        ) : null}

        <Field label="The request goes out" htmlFor={`${idp}send`} error={errors.send}>
          <Select
            id={`${idp}send`}
            name="send"
            value={send}
            onChange={(e) => setSend(e.target.value)}
          >
            {SEND_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Due" htmlFor={`${idp}due`} error={errors.due}>
          <Select id={`${idp}due`} name="due" value={due} onChange={(e) => setDue(e.target.value)}>
            {DUE_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </Select>
        </Field>
        {type?.needsBusiness ? (
          <Field
            label="Business name"
            htmlFor={`${idp}business`}
            error={errors.business_name}
            hint="Used for the business folder in SharePoint."
          >
            <Input
              id={`${idp}business`}
              name="business_name"
              maxLength={120}
              defaultValue={initial?.businessName ?? ''}
            />
          </Field>
        ) : null}
      </div>
      {type?.problem ? <p className="text-sm text-red-700">{type.problem}</p> : null}
      {numberNote && !type?.problem ? (
        <p className="text-sm text-neutral-700">{numberNote}</p>
      ) : null}

      <Field
        label="Note to client (optional)"
        htmlFor={`${idp}note`}
        error={errors.note_to_client}
        hint="Shown on every request it creates and in the email. Do not include SSNs or account numbers."
      >
        <Textarea
          id={`${idp}note`}
          name="note_to_client"
          maxLength={1000}
          defaultValue={initial?.note ?? ''}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="notify"
          defaultChecked={initial?.notify ?? true}
          className="size-4 accent-brand-700"
        />
        Email the client each time a request goes out
      </label>

      <div className="rounded-xl bg-brand-50 p-3 text-sm" aria-live="polite">
        {problems.length ? (
          <p className="text-red-700">{problems.join(' ')}</p>
        ) : (
          <>
            <p className="font-medium text-brand-900">
              {describeFrequency(rule)}. Sent {describeSend(rule)}, {describeDue(rule.dueDays)}.
            </p>
            <p className="mt-2 text-neutral-700">Next requests:</p>
            <ul className="mt-1 space-y-1 text-neutral-800">
              {preview.map((o) => (
                <li key={o.start}>
                  <span className="font-medium">{periodLabel(o.start, o.end)}</span>
                  <span className="text-neutral-600">
                    {' '}
                    · goes out {shortDate(o.sendDate)}
                    {o.dueDate ? ` · due ${shortDate(o.dueDate)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      <ActionMessage state={state} />
      <SubmitButton disabled={!typeId || problems.length > 0} pendingLabel="Saving…">
        {initial ? 'Save changes' : 'Start repeating request'}
      </SubmitButton>
    </form>
  );
}
