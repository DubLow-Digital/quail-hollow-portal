'use client';

import { useActionState, useMemo, useState } from 'react';
import type { ActionState } from '@/lib/actions';
import { MIME_LABELS, SUPPORTED_MIME_TYPES } from '@/lib/files/types';
import { DEFAULT_NAMING_TEMPLATE, buildFilename } from '@/lib/naming/filename';
import { Field, Input, Textarea, cx } from '@/components/ui';
import type { Json } from '@/lib/db/types';
import { parseFormSchema } from '@/lib/forms/schema';
import { FormBuilder } from './form-builder';
import { SubmitButton } from '@/components/submit-button';
import { ActionMessage } from '@/components/action-forms';

export interface DocumentTypeValues {
  id?: string;
  name?: string;
  description?: string;
  slug_for_filename?: string;
  naming_template?: string;
  target_subfolder?: string;
  accepted_mime?: string[];
  max_mb?: number;
  requires_year?: boolean;
  requires_front_back?: boolean;
  active?: boolean;
  sort_order?: number;
  kind?: 'upload' | 'form';
  form_schema?: Json | null;
}

export function DocumentTypeForm({
  action,
  values = {},
}: {
  action: (prev: ActionState, form: FormData) => Promise<ActionState>;
  values?: DocumentTypeValues;
}) {
  const [state, formAction] = useActionState(action, { ok: false });
  const errors = state.fieldErrors ?? {};
  const [template, setTemplate] = useState(values.naming_template ?? DEFAULT_NAMING_TEMPLATE);
  const [slug, setSlug] = useState(values.slug_for_filename ?? '');
  const [requiresYear, setRequiresYear] = useState(values.requires_year ?? false);
  const [kind, setKind] = useState<'upload' | 'form'>(values.kind ?? 'upload');
  const [name, setName] = useState(values.name ?? '');
  const initialForm = useMemo(() => {
    const parsed = parseFormSchema(values.form_schema ?? null);
    return parsed.ok ? parsed.schema : null;
  }, [values.form_schema]);
  const isForm = kind === 'form';
  const accepted = values.accepted_mime ?? [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/heic',
  ];

  const preview = useMemo(() => {
    try {
      return buildFilename(template, {
        firstName: 'Jane',
        lastName: 'Smith',
        docSlug: slug || 'DocSlug',
        taxYear: requiresYear ? new Date().getFullYear() - 1 : null,
        businessName: 'Acme Widgets',
        extension: 'pdf',
        date: new Date(),
      });
    } catch (err) {
      return `⚠ ${(err as Error).message}`;
    }
  }, [template, slug, requiresYear]);
  // A repeating request also has a period (for example the 1st to the 15th).
  const repeatingPreview = useMemo(() => {
    if (!template.includes('{Period}') && !template.includes('{PeriodOrDate}')) return null;
    try {
      return buildFilename(template, {
        firstName: 'Jane',
        lastName: 'Smith',
        docSlug: slug || 'DocSlug',
        taxYear: requiresYear ? new Date().getFullYear() - 1 : null,
        businessName: 'Acme Widgets',
        period: { start: '2026-12-01', end: '2026-12-15' },
        extension: 'pdf',
        date: new Date('2026-12-16T15:00:00Z'),
      });
    } catch {
      return null;
    }
  }, [template, slug, requiresYear]);

  return (
    <form action={formAction} className="space-y-4" noValidate>
      {values.id ? <input type="hidden" name="id" value={values.id} /> : null}
      <input type="hidden" name="kind" value={kind} />
      <fieldset>
        <legend className="text-sm font-medium text-neutral-800">What the client does</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2" role="radiogroup">
          {(
            [
              ['upload', 'File upload', 'The client takes a photo, scans or picks a file.'],
              ['form', 'Form', 'The client fills in questions you set; we receive a PDF.'],
            ] as const
          ).map(([value, label, hint]) => (
            <label
              key={value}
              className={cx(
                'flex cursor-pointer gap-3 rounded-xl p-3 ring-1',
                kind === value ? 'bg-brand-50 ring-brand-600' : 'bg-white ring-neutral-200',
              )}
            >
              <input
                type="radio"
                name="kind_choice"
                value={value}
                checked={kind === value}
                onChange={() => setKind(value)}
                className="mt-1 size-4 accent-brand-700"
              />
              <span>
                <span className="block font-medium text-brand-900">{label}</span>
                <span className="block text-sm text-neutral-600">{hint}</span>
              </span>
            </label>
          ))}
        </div>
        {errors.kind ? <p className="mt-1 text-sm text-red-700">{errors.kind}</p> : null}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name (shown to clients)" htmlFor="name" error={errors.name}>
          <Input
            id="name"
            name="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
          />
        </Field>
        <Field
          label="Filename slug"
          htmlFor="slug_for_filename"
          error={errors.slug_for_filename}
          hint="Used in the filename, e.g. DriversLicense."
        >
          <Input
            id="slug_for_filename"
            name="slug_for_filename"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            required
            maxLength={40}
          />
        </Field>
      </div>
      <Field label="Instructions for the client" htmlFor="description" error={errors.description}>
        <Textarea
          id="description"
          name="description"
          defaultValue={values.description}
          maxLength={1000}
        />
      </Field>
      <Field
        label="Naming template"
        htmlFor="naming_template"
        error={errors.naming_template}
        hint={
          <>
            Tokens:{' '}
            {
              '{FirstInitial} {FirstName} {LastName} {DocSlug} {TaxYear} {Business} {PeriodOrDate} {Period} {YYYY-MM-DD}'
            }
            . {'{PeriodOrDate}'} is the period a repeating request covers (2026-12-01to15, or
            2026-12 for a whole month), otherwise the day the file was sent. Wrap optional parts in
            [ ]. Must end with .{'{ext}'}. Names are kept short for Windows: long names are
            shortened to fit the folder. Example: <code className="font-mono">{preview}</code>
            {repeatingPreview ? (
              <>
                {' '}
                Repeating: <code className="font-mono">{repeatingPreview}</code>
              </>
            ) : null}
          </>
        }
      >
        <Input
          id="naming_template"
          name="naming_template"
          value={template}
          onChange={(e) => setTemplate(e.target.value)}
          className="font-mono text-sm"
          maxLength={200}
        />
      </Field>
      <Field
        label="Target subfolder"
        htmlFor="target_subfolder"
        error={errors.target_subfolder}
        hint="Inside the client's folder. Use {year} for the tax year and {business} for the business name, e.g. Individual/Tax Returns/{year}."
      >
        <Input
          id="target_subfolder"
          name="target_subfolder"
          defaultValue={values.target_subfolder}
          maxLength={300}
        />
      </Field>
      {isForm ? (
        <div className="space-y-2">
          <p className="text-sm font-medium text-neutral-800">Questions</p>
          <p className="text-xs text-neutral-500">
            The client&rsquo;s answers become one PDF, named and filed like any other document.
            Social Security numbers and protected answers are never saved until the client submits.
          </p>
          <FormBuilder initial={initialForm} title={name} error={errors.form_schema} />
        </div>
      ) : null}
      <fieldset className={isForm ? 'hidden' : undefined}>
        <legend className="text-sm font-medium text-neutral-800">Accepted file types</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {SUPPORTED_MIME_TYPES.map((mime) => (
            <label key={mime} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="accepted_mime"
                value={mime}
                defaultChecked={accepted.includes(mime)}
                className="size-4 accent-brand-700"
              />
              {MIME_LABELS[mime] ?? mime}
            </label>
          ))}
        </div>
        {errors.accepted_mime ? (
          <p className="mt-1 text-sm text-red-700">{errors.accepted_mime}</p>
        ) : null}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-3">
        <div className={isForm ? 'hidden' : undefined}>
          <Field label="Max size (MB)" htmlFor="max_mb" error={errors.max_mb}>
            <Input
              id="max_mb"
              name="max_mb"
              type="number"
              min={1}
              max={250}
              defaultValue={values.max_mb ?? 50}
            />
          </Field>
        </div>
        <Field label="Sort order" htmlFor="sort_order" error={errors.sort_order}>
          <Input
            id="sort_order"
            name="sort_order"
            type="number"
            min={0}
            defaultValue={values.sort_order ?? 100}
          />
        </Field>
      </div>
      <div className="flex flex-wrap gap-6">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="requires_year"
            checked={requiresYear}
            onChange={(e) => setRequiresYear(e.target.checked)}
            className="size-4 accent-brand-700"
          />
          Requires a tax year
        </label>
        <label className={cx('flex items-center gap-2 text-sm', isForm && 'hidden')}>
          <input
            type="checkbox"
            name="requires_front_back"
            defaultChecked={values.requires_front_back ?? false}
            className="size-4 accent-brand-700"
          />
          Needs front and back
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="active"
            defaultChecked={values.active ?? true}
            className="size-4 accent-brand-700"
          />
          Active (available for new requests)
        </label>
      </div>
      <p className={cx('text-xs text-neutral-500', isForm && 'hidden')}>
        Needs front and back: clients see &ldquo;(front and back)&rdquo; after the name, are asked
        for both sides, and Scan document asks for the front, then the back. When it is off, front
        and back are not mentioned.
      </p>
      <ActionMessage state={state} />
      <SubmitButton pendingLabel="Saving…">Save document type</SubmitButton>
    </form>
  );
}
