'use client';

import { useActionState, useState } from 'react';
import type { ActionState } from '@/lib/actions';
import { Field, Input } from '@/components/ui';
import { SubmitButton } from '@/components/submit-button';
import { ActionMessage } from '@/components/action-forms';

/** Corrects the name of someone who may sign in. Their email and access do not change. */
export function EditNameForm({
  action,
  hidden,
  id,
  name,
  firstName,
  lastName,
}: {
  action: (prev: ActionState, form: FormData) => Promise<ActionState>;
  hidden: Record<string, string>;
  id: string;
  name: string;
  firstName: string;
  lastName: string;
}) {
  const [state, formAction] = useActionState(action, { ok: false });
  const errors = state.fieldErrors ?? {};
  // The fields exist only while open, so a list of people is not full of hidden name fields.
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary
        aria-label={`Edit name of ${name}`}
        className="inline-block cursor-pointer rounded-lg px-3 py-2 text-sm font-medium text-brand-700 hover:bg-brand-50"
      >
        Edit name
      </summary>
      {open ? (
        <form action={formAction} className="mt-2 space-y-3" noValidate>
          {Object.entries(hidden).map(([key, value]) => (
            <input key={key} type="hidden" name={key} value={value} />
          ))}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="First name" htmlFor={`first_${id}`} error={errors.first_name}>
              <Input
                id={`first_${id}`}
                name="first_name"
                defaultValue={firstName}
                autoComplete="off"
                maxLength={100}
              />
            </Field>
            <Field label="Last name" htmlFor={`last_${id}`} error={errors.last_name}>
              <Input
                id={`last_${id}`}
                name="last_name"
                defaultValue={lastName}
                autoComplete="off"
                maxLength={100}
              />
            </Field>
          </div>
          <SubmitButton size="sm" pendingLabel="Saving…">
            Save name
          </SubmitButton>
          <ActionMessage state={state} />
        </form>
      ) : null}
    </details>
  );
}
