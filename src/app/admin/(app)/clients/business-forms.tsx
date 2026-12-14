'use client';

import { useActionState } from 'react';
import type { ActionState } from '@/lib/actions';
import { ENTITY_TYPES } from '@/lib/status';
import { Field, Input, Select } from '@/components/ui';
import { SubmitButton } from '@/components/submit-button';
import { ActionMessage } from '@/components/action-forms';

type Action = (prev: ActionState, form: FormData) => Promise<ActionState>;

const BUSINESS_TYPES = ENTITY_TYPES.filter((t) => t.value !== 'individual');

/**
 * Adds a business to an individual client, or edits one. When adding, the household's
 * people can be ticked to see it straight away.
 */
export function BusinessForm({
  action,
  submitLabel,
  hidden,
  values = {},
  people,
}: {
  action: Action;
  submitLabel: string;
  hidden: Record<string, string>;
  values?: { business_name?: string | null; entity_type?: string | null; phone?: string | null };
  /** When adding: the household's people, ticked by default for the main contact. */
  people?: { id: string; name: string; email: string; primary: boolean }[];
}) {
  const [state, formAction] = useActionState(action, { ok: false });
  const errors = state.fieldErrors ?? {};
  const idPrefix = people ? 'new_business' : 'business';

  return (
    <form action={formAction} className="space-y-4" noValidate>
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <Field label="Business name" htmlFor={`${idPrefix}_name`} error={errors.business_name}>
        <Input
          id={`${idPrefix}_name`}
          name="business_name"
          defaultValue={values.business_name ?? ''}
          autoComplete="off"
          required
          maxLength={120}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Kind of business" htmlFor={`${idPrefix}_type`} error={errors.entity_type}>
          <Select
            id={`${idPrefix}_type`}
            name="entity_type"
            defaultValue={values.entity_type ?? ''}
            required
          >
            <option value="" disabled>
              Choose…
            </option>
            {BUSINESS_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Phone (optional)" htmlFor={`${idPrefix}_phone`} error={errors.phone}>
          <Input
            id={`${idPrefix}_phone`}
            name="phone"
            type="tel"
            defaultValue={values.phone ?? ''}
            autoComplete="off"
            maxLength={30}
          />
        </Field>
      </div>
      {people?.length ? (
        <fieldset>
          <legend className="text-sm font-medium text-neutral-800">Who can see it</legend>
          <p className="text-sm text-neutral-600">
            Add a business partner afterwards on the business&apos;s own page.
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            {people.map((p) => (
              <label
                key={p.id}
                className="flex min-h-11 items-center gap-2 rounded-xl bg-white px-3 ring-1 ring-neutral-200"
              >
                <input
                  type="checkbox"
                  name="access"
                  value={p.id}
                  defaultChecked={p.primary}
                  className="size-4 accent-brand-700"
                />
                <span className="text-sm">
                  {p.name}
                  {p.primary ? <span className="text-neutral-500"> (main contact)</span> : null}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <ActionMessage state={state} />
      <SubmitButton pendingLabel="Saving…">{submitLabel}</SubmitButton>
    </form>
  );
}

export interface AccessGridAccount {
  id: string;
  name: string;
  kind: 'individual' | 'business';
}

export interface AccessGridPerson {
  email: string;
  name: string;
  /** Account id → role, for the accounts this person can see now. */
  access: Record<string, 'primary' | 'member'>;
}

/**
 * "Who sees what" for a family: each person against the household and each business.
 * A main contact's box is fixed (change the main contact first).
 */
export function AccessGrid({
  action,
  householdId,
  accounts,
  people,
  version,
}: {
  action: Action;
  householdId: string;
  accounts: AccessGridAccount[];
  people: AccessGridPerson[];
  /** Changes when the saved access changes, so the boxes show what was saved. */
  version: string;
}) {
  const [state, formAction] = useActionState(action, { ok: false });

  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="household_id" value={householdId} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-max text-sm">
          <thead>
            <tr className="border-b border-neutral-200 text-left">
              <th scope="col" className="py-2 pr-4 font-semibold text-neutral-800">
                Person
              </th>
              {accounts.map((a) => (
                <th
                  key={a.id}
                  scope="col"
                  className="px-3 py-2 text-center font-semibold text-neutral-800"
                >
                  <span className="block">{a.name}</span>
                  <span className="block text-xs font-normal text-neutral-500">
                    {a.kind === 'business' ? 'Business' : 'Individual'}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody key={version}>
            {people.map((p) => (
              <tr key={p.email} className="border-b border-neutral-100">
                <th scope="row" className="py-2 pr-4 text-left font-normal">
                  <span className="block font-medium text-neutral-900">{p.name}</span>
                  <span className="block text-xs text-neutral-500">{p.email}</span>
                </th>
                {accounts.map((a) => {
                  const role = p.access[a.id];
                  const value = `${a.id}|${p.email}`;
                  const label = `${p.name} can see ${a.name}`;
                  return (
                    <td key={a.id} className="px-3 py-2 text-center">
                      {role === 'primary' ? (
                        <>
                          {/* Kept: a main contact is not removed from here. */}
                          <input type="hidden" name="access" value={value} />
                          <input
                            type="checkbox"
                            checked
                            disabled
                            readOnly
                            aria-label={`${label} (main contact)`}
                            className="size-5 accent-brand-700"
                          />
                          <span className="block text-xs text-neutral-500">Main contact</span>
                        </>
                      ) : (
                        <input
                          type="checkbox"
                          name="access"
                          value={value}
                          defaultChecked={Boolean(role)}
                          aria-label={label}
                          className="size-5 accent-brand-700"
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-sm text-neutral-600">
        Ticking a box lets that person see the account the next time they sign in; they use the same
        sign-in for every account. Unticking removes it. Someone with no boxes left can no longer
        sign in.
      </p>
      <ActionMessage state={state} />
      <SubmitButton pendingLabel="Saving…">Save who sees what</SubmitButton>
    </form>
  );
}
