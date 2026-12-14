'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import {
  displayValue,
  draftSafeValues,
  formatSsn,
  groupBounds,
  isProtected,
  tableProgress,
  validateValues,
  FORM_LIMITS,
  type FormErrors,
  type FormRow,
  type FormSchema,
  type FormValues,
  type GroupField,
  type SimpleField,
  type TableColumn,
  type TableField,
} from '@/lib/forms/schema';
import { buildFormPdf, loadLogo } from '@/lib/forms/pdf';
import { postJson, sendFile, SERVER_ERRORS } from '@/lib/upload/send-file';
import { ACTIVITY_EVENT } from '@/components/client/idle-logout';
import { Alert, Button, Input, Select, Textarea, cx } from '@/components/ui';

/**
 * The client's fill-in form (also the admin "Preview as client" view). Answers stay in this
 * browser: drafts are saved without Social Security numbers or Protected answers, and on
 * submit the browser builds the PDF and sends it like any other file.
 */

export interface FormFillerProps {
  schema: FormSchema;
  /** Starting answers (blanks, the office's rows and any saved draft). */
  initial: FormValues;
  /** Rows per table that came from Quail Hollow (read-only office columns). */
  listed: Record<string, number>;
  title: string;
  clientName: string;
  businessName?: string | null;
  taxYear?: number | null;
  /** Who is signed in (shown in the PDF as "Submitted … by …"). */
  submittedBy: string;
  mode: 'client' | 'preview';
  requestId?: string;
  /** When the saved draft was last saved. */
  savedAt?: string | null;
}

type Phase = 'edit' | 'review' | 'sending' | 'success';
type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'signed_out';

const SAVE_DEBOUNCE_MS = 2_000;
const SAVE_MIN_INTERVAL_MS = 10_000;

/** Waits a moment after typing stops, and at least 10 seconds between saves. */
function saveDelay(lastSavedAt: number): number {
  return Math.max(SAVE_DEBOUNCE_MS, lastSavedAt + SAVE_MIN_INTERVAL_MS - Date.now());
}

/** DOM id for an answer path ("dependents.0.ssn" -> "f-dependents-0-ssn"). */
function domId(path: string): string {
  return `f-${path.replace(/\./g, '-')}`;
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function hasProtected(schema: FormSchema): boolean {
  return schema.fields.some((f) =>
    f.type === 'group' ? f.fields.some(isProtected) : f.type !== 'table' && isProtected(f),
  );
}

/** Something was typed into an SSN or Protected field (those are never saved in a draft). */
function protectedTyped(schema: FormSchema, values: FormValues): boolean {
  return schema.fields.some((f) => {
    if (f.type === 'group')
      return ((values[f.id] as FormRow[] | undefined) ?? []).some((item) =>
        f.fields.some((s) => isProtected(s) && (item[s.id] ?? '').trim() !== ''),
      );
    if (f.type === 'table' || !isProtected(f)) return false;
    return ((values[f.id] as string | undefined) ?? '').trim() !== '';
  });
}

export function FormFiller(props: FormFillerProps) {
  const { schema, listed, mode, requestId } = props;
  const router = useRouter();
  const [values, setValues] = useState<FormValues>(props.initial);
  // "Re-enter to confirm" for SSNs: kept only in memory, never saved or sent.
  const [confirms, setConfirms] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState(false);
  const [phase, setPhase] = useState<Phase>('edit');
  const [progress, setProgress] = useState(0);
  const [sendError, setSendError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>(props.savedAt ? 'saved' : 'idle');
  const [savedAt, setSavedAt] = useState<string | null>(props.savedAt ?? null);
  const [dirty, setDirty] = useState(false);
  const version = useRef(0);
  const lastSave = useRef(0);
  const saveTimer = useRef<number | null>(null);
  const closed = useRef(false);
  const protectedFields = useMemo(() => hasProtected(schema), [schema]);

  const errors = useMemo(() => {
    const found: FormErrors = validateValues(schema, values, listed);
    // SSNs must be typed twice and match.
    for (const f of schema.fields) {
      const check = (field: SimpleField, path: string, value: string | undefined) => {
        if (field.type !== 'ssn' || !value?.trim() || found[path]) return;
        if ((confirms[path] ?? '') !== formatSsn(value))
          found[`${path}#confirm`] = 'The numbers do not match.';
      };
      if (f.type === 'group') {
        const items = (values[f.id] as FormRow[] | undefined) ?? [];
        items.forEach((item, i) =>
          f.fields.forEach((s) => check(s, `${f.id}.${i}.${s.id}`, item[s.id])),
        );
      } else if (f.type !== 'table') {
        check(f, f.id, values[f.id] as string | undefined);
      }
    }
    return found;
  }, [schema, values, listed, confirms]);

  const errorFor = (path: string) => (checked ? errors[path] : undefined);

  // ---- autosave (client only) -------------------------------------------------------------

  const valuesRef = useRef(values);
  useEffect(() => {
    valuesRef.current = values;
  }, [values]);

  const saveDraft = useCallback(async (): Promise<boolean> => {
    if (mode !== 'client' || !requestId || closed.current) return false;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const at = version.current;
    lastSave.current = Date.now();
    setSaveState('saving');
    try {
      const res = await postJson('/api/forms/draft', {
        requestId,
        data: draftSafeValues(schema, valuesRef.current),
      });
      if (res.status === 401) {
        setSaveState('signed_out');
        return false;
      }
      if (res.status === 409) {
        closed.current = true;
        setSaveState('error');
        return false;
      }
      if (!res.ok) {
        setSaveState('error');
        return false;
      }
      setSavedAt(res.data.savedAt as string);
      setSaveState('saved');
      if (version.current === at) setDirty(false);
      return true;
    } catch {
      setSaveState('error');
      return false;
    }
  }, [mode, requestId, schema]);

  function schedule() {
    if (mode !== 'client') return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    const wait = saveDelay(lastSave.current);
    saveTimer.current = window.setTimeout(() => void saveDraft(), wait);
  }

  useEffect(
    () => () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    },
    [],
  );

  // Warn before leaving with answers that are not saved (SSNs are never saved).
  const typedProtected = useMemo(() => protectedTyped(schema, values), [schema, values]);
  useEffect(() => {
    if (mode !== 'client' || phase === 'success') return;
    if (!dirty && !typedProtected && phase !== 'sending') return;
    const handler = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [mode, dirty, typedProtected, phase]);

  function changed(next: (v: FormValues) => FormValues) {
    setValues(next);
    version.current++;
    setDirty(true);
    window.dispatchEvent(new Event(ACTIVITY_EVENT));
    schedule();
  }

  function setSimple(id: string, value: string) {
    changed((v) => ({ ...v, [id]: value }));
  }

  function setCell(listId: string, index: number, key: string, value: string) {
    changed((v) => {
      const rows = [...((v[listId] as FormRow[] | undefined) ?? [])];
      rows[index] = { ...rows[index], [key]: value };
      return { ...v, [listId]: rows };
    });
  }

  function addItem(listId: string, blank: FormRow) {
    changed((v) => ({ ...v, [listId]: [...((v[listId] as FormRow[] | undefined) ?? []), blank] }));
  }

  function removeItem(listId: string, index: number) {
    changed((v) => ({
      ...v,
      [listId]: ((v[listId] as FormRow[] | undefined) ?? []).filter((_, i) => i !== index),
    }));
    // Confirmations follow their SSN field by index; drop them for this list.
    setConfirms((c) =>
      Object.fromEntries(Object.entries(c).filter(([k]) => !k.startsWith(`${listId}.`))),
    );
  }

  // ---- review and submit --------------------------------------------------------------------

  function review() {
    setChecked(true);
    const first = Object.keys(errors)[0];
    if (first) {
      const el =
        document.getElementById(domId(first.replace('#confirm', '-confirm'))) ??
        document.getElementById(domId(first.split('#')[0]!));
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      (el as HTMLElement | null)?.focus?.({ preventScroll: true });
      return;
    }
    if (mode === 'client') void saveDraft();
    setPhase('review');
    window.scrollTo({ top: 0 });
  }

  async function makePdf(sample: boolean) {
    return buildFormPdf({
      schema,
      values,
      title: props.title,
      clientName: props.clientName,
      businessName: props.businessName,
      taxYear: props.taxYear,
      submittedBy: props.submittedBy,
      submittedAt: new Date(),
      logoPng: await loadLogo(),
      sample,
    });
  }

  async function submit() {
    if (mode !== 'client' || !requestId) return;
    setPhase('sending');
    setSendError(null);
    setProgress(0);
    try {
      const pdf = await makePdf(false);
      const blob = new Blob([pdf.bytes as BlobPart], { type: 'application/pdf' });
      const result = await sendFile(
        {
          requestId,
          blob,
          mime: 'application/pdf',
          captureMethod: 'form',
          pageCount: Math.min(pdf.pageCount, 100),
        },
        { onProgress: setProgress },
      );
      if (result.ok) {
        closed.current = true;
        setDirty(false);
        setPhase('success');
        router.refresh();
        return;
      }
      setSendError(result.cancelled ? null : result.message);
      setPhase('review');
    } catch {
      setSendError('We could not prepare your form. Please try again.');
      setPhase('review');
    }
  }

  async function downloadSample() {
    const pdf = await makePdf(true);
    const url = URL.createObjectURL(new Blob([pdf.bytes as BlobPart], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `Sample - ${props.title}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // ---- screens --------------------------------------------------------------------------------

  if (phase === 'success') {
    return (
      <div
        className="space-y-3 rounded-2xl bg-emerald-50 p-5 text-center ring-1 ring-emerald-200"
        role="status"
      >
        <p className="text-4xl" aria-hidden="true">
          ✓
        </p>
        <p className="text-lg font-semibold text-emerald-900">
          Thank you! We received your {props.title}.
        </p>
        <p className="text-sm text-emerald-900">We will let you know if anything else is needed.</p>
      </div>
    );
  }

  if (phase === 'review' || phase === 'sending') {
    return (
      <div className="space-y-5">
        <div>
          <h2 className="text-lg font-semibold text-brand-900">Check your answers</h2>
          <p className="text-sm text-neutral-600">
            Make sure everything is right, then submit. Social Security numbers show only the last 4
            digits here.
          </p>
        </div>
        <Answers schema={schema} values={values} />
        {sendError ? (
          <Alert tone="error">
            {sendError}
            {sendError === SERVER_ERRORS.unauthorized ? (
              <>
                {' '}
                <a href="/login" className="font-medium underline">
                  Sign in again
                </a>
              </>
            ) : null}
          </Alert>
        ) : null}
        {phase === 'sending' ? (
          <div role="status" aria-live="polite" className="space-y-2">
            <p className="text-sm text-neutral-700">Sending… {progress}%</p>
            <div className="h-2 overflow-hidden rounded-full bg-neutral-200">
              <div
                className="h-full bg-brand-700 transition-all"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row">
            {mode === 'client' ? (
              <Button type="button" size="lg" onClick={() => void submit()}>
                Submit to Quail Hollow
              </Button>
            ) : (
              <Button
                type="button"
                size="lg"
                variant="secondary"
                onClick={() => void downloadSample()}
              >
                Download sample PDF
              </Button>
            )}
            <Button type="button" size="lg" variant="secondary" onClick={() => setPhase('edit')}>
              Back to edit
            </Button>
          </div>
        )}
        {mode === 'preview' ? (
          <p className="text-sm text-neutral-500">Preview only. Nothing is saved or sent.</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {mode === 'preview' ? (
        <Alert tone="warning">
          Preview: this is what the client sees. Nothing is saved or sent.
        </Alert>
      ) : (
        <p className="text-sm text-neutral-600">
          {protectedFields
            ? 'Your answers are saved as you go, so you can finish later. Social Security numbers and protected answers are never saved until you submit.'
            : 'Your answers are saved as you go, so you can finish later.'}
        </p>
      )}

      {schema.fields.map((f) => {
        if (f.type === 'group')
          return (
            <GroupSection
              key={f.id}
              group={f}
              items={(values[f.id] as FormRow[] | undefined) ?? []}
              errorFor={errorFor}
              confirms={confirms}
              setConfirm={(path, v) => setConfirms((c) => ({ ...c, [path]: v }))}
              onChange={(i, key, v) => setCell(f.id, i, key, v)}
              onAdd={() => addItem(f.id, Object.fromEntries(f.fields.map((s) => [s.id, ''])))}
              onRemove={(i) => removeItem(f.id, i)}
            />
          );
        if (f.type === 'table')
          return (
            <TableSection
              key={f.id}
              table={f}
              rows={(values[f.id] as FormRow[] | undefined) ?? []}
              listed={listed[f.id] ?? 0}
              errorFor={errorFor}
              onChange={(i, key, v) => setCell(f.id, i, key, v)}
              onAdd={() => addItem(f.id, Object.fromEntries(f.columns.map((c) => [c.id, ''])))}
              onRemove={(i) => removeItem(f.id, i)}
            />
          );
        return (
          <SimpleInput
            key={f.id}
            field={f}
            path={f.id}
            value={(values[f.id] as string | undefined) ?? ''}
            onChange={(v) => setSimple(f.id, v)}
            error={errorFor(f.id)}
            confirm={confirms[f.id] ?? ''}
            setConfirm={(v) => setConfirms((c) => ({ ...c, [f.id]: v }))}
            confirmError={errorFor(`${f.id}#confirm`)}
          />
        );
      })}

      {checked && Object.keys(errors).length ? (
        <Alert tone="error">Some answers need attention. They are marked above.</Alert>
      ) : null}

      <div className="sticky bottom-0 -mx-4 space-y-2 border-t border-neutral-200 bg-white/95 px-4 py-3 backdrop-blur sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:p-0">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Button type="button" size="lg" onClick={review}>
            {mode === 'client' ? 'Review and submit' : 'Check my answers'}
          </Button>
          {mode === 'preview' ? (
            <Button
              type="button"
              size="lg"
              variant="secondary"
              onClick={() => void downloadSample()}
            >
              Download sample PDF
            </Button>
          ) : null}
          {mode === 'client' ? (
            <SaveStatus state={saveState} savedAt={savedAt} dirty={dirty} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SaveStatus({
  state,
  savedAt,
  dirty,
}: {
  state: SaveState;
  savedAt: string | null;
  dirty: boolean;
}) {
  let text = '';
  if (state === 'saving') text = 'Saving…';
  else if (state === 'error') text = 'Not saved. Check your connection.';
  else if (state === 'signed_out')
    text = 'You were signed out. Sign in again to keep your answers.';
  else if (savedAt && !dirty) text = `Saved ${timeLabel(savedAt)}`;
  else if (savedAt) text = `Last saved ${timeLabel(savedAt)}`;
  return (
    <p
      className={cx(
        'text-sm',
        state === 'error' || state === 'signed_out' ? 'text-red-700' : 'text-neutral-500',
      )}
      aria-live="polite"
    >
      {text}
    </p>
  );
}

// ---- fields -------------------------------------------------------------------------------------

function FieldShell({
  id,
  label,
  help,
  required,
  error,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  required?: boolean;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-base font-medium text-neutral-900">
        {label}
        {required ? null : <span className="font-normal text-neutral-500"> (optional)</span>}
      </label>
      {help ? <p className="text-sm text-neutral-600">{help}</p> : null}
      {children}
      {error ? (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SimpleInput({
  field,
  path,
  value,
  onChange,
  error,
  confirm,
  setConfirm,
  confirmError,
}: {
  field: SimpleField;
  path: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  confirm?: string;
  setConfirm?: (v: string) => void;
  confirmError?: string;
}) {
  const id = domId(path);
  const invalid = error ? true : undefined;
  const common = {
    id,
    value,
    'aria-invalid': invalid,
    onChange: (e: { target: { value: string } }) => onChange(e.target.value),
  };

  switch (field.type) {
    case 'info':
      return (
        <div className="space-y-1">
          <h3 className="text-lg font-semibold text-brand-900">{field.label}</h3>
          {field.help ? <p className="text-sm text-neutral-700">{field.help}</p> : null}
        </div>
      );
    case 'certify':
      return (
        <div className="space-y-1.5">
          <label className="flex min-h-11 items-start gap-3 text-base text-neutral-900">
            <input
              id={id}
              type="checkbox"
              checked={value === 'yes'}
              onChange={(e) => onChange(e.target.checked ? 'yes' : '')}
              className="mt-1 size-5 shrink-0 accent-brand-700"
              aria-invalid={invalid}
            />
            <span>{field.label}</span>
          </label>
          {error ? (
            <p className="text-sm text-red-700" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      );
    case 'yes_no':
      return (
        <fieldset className="space-y-1.5">
          <legend className="text-base font-medium text-neutral-900">
            {field.label}
            {field.required ? null : (
              <span className="font-normal text-neutral-500"> (optional)</span>
            )}
          </legend>
          {field.help ? <p className="text-sm text-neutral-600">{field.help}</p> : null}
          <div className="flex gap-3" id={id} tabIndex={-1}>
            {(['yes', 'no'] as const).map((choice) => (
              <label
                key={choice}
                className={cx(
                  'flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-xl text-base font-medium ring-1',
                  value === choice
                    ? 'bg-brand-700 text-white ring-brand-700'
                    : 'bg-white text-brand-800 ring-brand-200',
                )}
              >
                <input
                  type="radio"
                  name={id}
                  value={choice}
                  checked={value === choice}
                  onChange={() => onChange(choice)}
                  className="sr-only"
                />
                {choice === 'yes' ? 'Yes' : 'No'}
              </label>
            ))}
          </div>
          {error ? (
            <p className="text-sm text-red-700" role="alert">
              {error}
            </p>
          ) : null}
        </fieldset>
      );
    case 'ssn':
      return (
        <SsnInput
          field={field}
          id={id}
          value={value}
          onChange={onChange}
          error={error}
          confirm={confirm ?? ''}
          setConfirm={setConfirm ?? (() => undefined)}
          confirmError={confirmError}
        />
      );
    default:
      return (
        <FieldShell
          id={id}
          label={field.label}
          help={field.help}
          required={field.required}
          error={error}
        >
          {field.type === 'textarea' ? (
            <Textarea {...common} maxLength={FORM_LIMITS.value} autoComplete="off" />
          ) : field.type === 'select' ? (
            <Select {...common}>
              <option value="">Choose…</option>
              {(field.options ?? []).map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </Select>
          ) : (
            <TypedInput type={field.type} common={common} sensitive={isProtected(field)} />
          )}
        </FieldShell>
      );
  }
}

function TypedInput({
  type,
  common,
  sensitive,
}: {
  type: string;
  common: { id: string; value: string; onChange: (e: { target: { value: string } }) => void };
  sensitive?: boolean;
}) {
  const props = { ...common, maxLength: FORM_LIMITS.shortValue, autoComplete: 'off' };
  switch (type) {
    case 'date':
      return <Input {...props} type="date" />;
    case 'number':
      return <Input {...props} type="text" inputMode="decimal" />;
    case 'currency':
      return (
        <div className="relative">
          <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-neutral-500">
            $
          </span>
          <Input {...props} type="text" inputMode="decimal" className="pl-7" />
        </div>
      );
    case 'email':
      return <Input {...props} type="email" autoComplete="email" />;
    case 'phone':
      return <Input {...props} type="tel" autoComplete="tel" />;
    default:
      return (
        <Input
          {...props}
          type="text"
          {...(sensitive ? { 'data-1p-ignore': true, 'data-lpignore': 'true' } : {})}
        />
      );
  }
}

function SsnInput({
  field,
  id,
  value,
  onChange,
  error,
  confirm,
  setConfirm,
  confirmError,
}: {
  field: SimpleField;
  id: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  confirm: string;
  setConfirm: (v: string) => void;
  confirmError?: string;
}) {
  const [show, setShow] = useState(false);
  const masked = {
    type: show ? 'text' : 'password',
    inputMode: 'numeric' as const,
    autoComplete: 'off',
    maxLength: 11,
    spellCheck: false,
    'data-1p-ignore': true,
    'data-lpignore': 'true',
    className: 'font-mono tracking-wider',
  };
  return (
    <div className="space-y-3">
      <FieldShell
        id={id}
        label={field.label}
        help={field.help}
        required={field.required}
        error={error}
      >
        <div className="flex gap-2">
          <Input
            {...masked}
            id={id}
            value={value}
            placeholder="123-45-6789"
            aria-invalid={error ? true : undefined}
            onChange={(e) => onChange(formatSsn(e.target.value))}
          />
          <Button
            type="button"
            variant="secondary"
            onClick={() => setShow((s) => !s)}
            aria-pressed={show}
            aria-controls={`${id} ${id}-confirm`}
          >
            {show ? 'Hide' : 'Show'}
          </Button>
        </div>
      </FieldShell>
      {value ? (
        <FieldShell id={`${id}-confirm`} label="Re-enter to confirm" required error={confirmError}>
          <Input
            {...masked}
            id={`${id}-confirm`}
            value={confirm}
            aria-invalid={confirmError ? true : undefined}
            onChange={(e) => setConfirm(formatSsn(e.target.value))}
          />
        </FieldShell>
      ) : null}
    </div>
  );
}

// ---- sections -----------------------------------------------------------------------------------

function GroupSection({
  group,
  items,
  errorFor,
  confirms,
  setConfirm,
  onChange,
  onAdd,
  onRemove,
}: {
  group: GroupField;
  items: FormRow[];
  errorFor: (path: string) => string | undefined;
  confirms: Record<string, string>;
  setConfirm: (path: string, v: string) => void;
  onChange: (index: number, key: string, value: string) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}) {
  const { min, max } = groupBounds(group);
  const noun = group.itemLabel || 'item';
  return (
    <section className="space-y-3" aria-labelledby={domId(group.id)}>
      <div>
        <h3 id={domId(group.id)} tabIndex={-1} className="text-lg font-semibold text-brand-900">
          {group.label}
        </h3>
        {group.help ? <p className="text-sm text-neutral-700">{group.help}</p> : null}
        {errorFor(group.id) ? (
          <p className="text-sm text-red-700" role="alert">
            {errorFor(group.id)}
          </p>
        ) : null}
      </div>
      {items.map((item, i) => (
        <div key={i} className="space-y-4 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-black/5">
          {group.repeat ? (
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-semibold text-brand-900">
                {noun} {i + 1}
              </h4>
              {items.length > min ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => onRemove(i)}>
                  Remove
                </Button>
              ) : null}
            </div>
          ) : null}
          {group.fields.map((s) => {
            const path = `${group.id}.${i}.${s.id}`;
            return (
              <SimpleInput
                key={s.id}
                field={s}
                path={path}
                value={item[s.id] ?? ''}
                onChange={(v) => onChange(i, s.id, v)}
                error={errorFor(path)}
                confirm={confirms[path] ?? ''}
                setConfirm={(v) => setConfirm(path, v)}
                confirmError={errorFor(`${path}#confirm`)}
              />
            );
          })}
        </div>
      ))}
      {group.repeat && items.length < max ? (
        <Button type="button" variant="secondary" onClick={onAdd} className="w-full sm:w-auto">
          + Add {items.length ? 'another' : 'a'} {noun.toLowerCase()}
        </Button>
      ) : null}
    </section>
  );
}

function officeLine(columns: TableColumn[], row: FormRow): string {
  return columns
    .map((c) => {
      const v = displayValue(c.type, row[c.id]);
      return v ? `${c.label} ${v}` : '';
    })
    .filter(Boolean)
    .join(' · ');
}

function TableSection({
  table,
  rows,
  listed,
  errorFor,
  onChange,
  onAdd,
  onRemove,
}: {
  table: TableField;
  rows: FormRow[];
  listed: number;
  errorFor: (path: string) => string | undefined;
  onChange: (index: number, key: string, value: string) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}) {
  const office = table.columns.filter((c) => c.source === 'office');
  const progress = tableProgress(table, rows, listed);
  return (
    <section className="space-y-3" aria-labelledby={domId(table.id)}>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h3 id={domId(table.id)} tabIndex={-1} className="text-lg font-semibold text-brand-900">
            {table.label}
          </h3>
          {table.help ? <p className="text-sm text-neutral-700">{table.help}</p> : null}
        </div>
        {rows.length ? (
          <p className="text-sm font-medium text-neutral-700" aria-live="polite">
            {progress.done} of {progress.total} done
          </p>
        ) : null}
      </div>
      {errorFor(table.id) ? (
        <p className="text-sm text-red-700" role="alert">
          {errorFor(table.id)}
        </p>
      ) : null}
      {rows.map((row, i) => {
        const fromOffice = i < listed;
        const editable = fromOffice
          ? table.columns.filter((c) => c.source === 'client')
          : table.columns;
        const done = tableProgress(table, [row], fromOffice ? 1 : 0).done === 1;
        return (
          <div
            key={i}
            className={cx(
              'space-y-3 rounded-2xl bg-white p-4 shadow-sm ring-1',
              done ? 'ring-emerald-200' : 'ring-black/5',
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <p className="font-semibold text-brand-900">
                {fromOffice && office.length ? officeLine(office, row) : `Row ${i + 1}`}
                {done ? (
                  <span className="ml-2 text-sm font-normal text-emerald-700">✓ Done</span>
                ) : null}
              </p>
              {!fromOffice ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => onRemove(i)}>
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {editable.map((c) => {
                const path = `${table.id}.${i}.${c.id}`;
                const asField: SimpleField = {
                  id: c.id,
                  type: c.type,
                  label: c.label,
                  required: c.required,
                  options: c.options,
                };
                return (
                  <SimpleInput
                    key={c.id}
                    field={asField}
                    path={path}
                    value={row[c.id] ?? ''}
                    onChange={(v) => onChange(i, c.id, v)}
                    error={errorFor(path)}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
      {table.allowAddRows && rows.length < FORM_LIMITS.tableRows ? (
        <Button type="button" variant="secondary" onClick={onAdd} className="w-full sm:w-auto">
          + Add a row
        </Button>
      ) : null}
    </section>
  );
}

// ---- review -----------------------------------------------------------------------------------

function Answers({ schema, values }: { schema: FormSchema; values: FormValues }) {
  const show = (type: SimpleField['type'], v: string | undefined) =>
    displayValue(type, v, { maskSsn: true }) || '—';
  return (
    <div className="space-y-4">
      {schema.fields.map((f) => {
        if (f.type === 'info') return null;
        if (f.type === 'group') {
          const items = (values[f.id] as FormRow[] | undefined) ?? [];
          return (
            <section key={f.id} className="space-y-2">
              <h3 className="font-semibold text-brand-900">{f.label}</h3>
              {items.map((item, i) => (
                <dl key={i} className="rounded-xl bg-white p-3 text-sm ring-1 ring-black/5">
                  {f.repeat ? (
                    <p className="mb-1 font-medium text-brand-900">
                      {f.itemLabel || 'Item'} {i + 1}
                    </p>
                  ) : null}
                  {f.fields
                    .filter((s) => s.type !== 'info')
                    .map((s) => (
                      <div key={s.id} className="flex flex-col py-0.5 sm:flex-row sm:gap-3">
                        <dt className="text-neutral-600 sm:w-1/2">{s.label}</dt>
                        <dd className="font-medium text-neutral-900">{show(s.type, item[s.id])}</dd>
                      </div>
                    ))}
                </dl>
              ))}
            </section>
          );
        }
        if (f.type === 'table') {
          const rows = (values[f.id] as FormRow[] | undefined) ?? [];
          return (
            <section key={f.id} className="space-y-2">
              <h3 className="font-semibold text-brand-900">
                {f.label} ({rows.length} {rows.length === 1 ? 'row' : 'rows'})
              </h3>
              <ul className="divide-y divide-neutral-100 rounded-xl bg-white text-sm ring-1 ring-black/5">
                {rows.map((row, i) => (
                  <li key={i} className="px-3 py-2">
                    {f.columns.map((c) => show(c.type, row[c.id])).join(' · ')}
                  </li>
                ))}
              </ul>
            </section>
          );
        }
        if (f.type === 'certify')
          return (
            <p key={f.id} className="text-sm text-neutral-900">
              {values[f.id] === 'yes' ? '☑' : '☐'} {f.label}
            </p>
          );
        return (
          <dl key={f.id} className="flex flex-col text-sm sm:flex-row sm:gap-3">
            <dt className="text-neutral-600 sm:w-1/2">{f.label}</dt>
            <dd className="font-medium text-neutral-900">
              {show(f.type, values[f.id] as string | undefined)}
            </dd>
          </dl>
        );
      })}
    </div>
  );
}
