'use client';

import { useActionState, useMemo, useState } from 'react';
import type { ActionState } from '@/lib/actions';
import { Field, Input, Select, Textarea } from '@/components/ui';
import { SubmitButton } from '@/components/submit-button';
import { ActionMessage } from '@/components/action-forms';
import { displayValue, officeColumns, type FormRow, type TableField } from '@/lib/forms/schema';
import { rowsForTable, type TabularResult } from '@/lib/forms/tabular';

export interface AssignableType {
  id: string;
  name: string;
  requiresYear: boolean;
  needsBusiness: boolean;
  /** A form: its tables with columns Quail Hollow fills in before sending. */
  isForm?: boolean;
  prefillTables?: TableField[];
}

export interface AssignableBundle {
  id: string;
  name: string;
  typeIds: string[];
}

export function AssignRequestsForm({
  clientId,
  types,
  bundles,
  defaultTaxYear,
  action,
}: {
  clientId: string;
  types: AssignableType[];
  bundles: AssignableBundle[];
  defaultTaxYear: number;
  action: (prev: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const [state, formAction] = useActionState(action, { ok: false });
  const errors = state.fieldErrors ?? {};
  const [bundleId, setBundleId] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const effective = useMemo(() => {
    const ids = new Set(picked);
    for (const id of bundles.find((b) => b.id === bundleId)?.typeIds ?? []) ids.add(id);
    return types.filter((t) => ids.has(t.id));
  }, [picked, bundleId, bundles, types]);
  const needsYear = effective.some((t) => t.requiresYear);
  const needsBusiness = effective.some((t) => t.needsBusiness);

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <form action={formAction} className="space-y-4" noValidate>
      <input type="hidden" name="client_id" value={clientId} />
      <Field label="Bundle (optional)" htmlFor="bundle_id">
        <Select
          id="bundle_id"
          name="bundle_id"
          value={bundleId}
          onChange={(e) => setBundleId(e.target.value)}
        >
          <option value="">No bundle</option>
          {bundles.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
      </Field>
      <fieldset>
        <legend className="text-sm font-medium text-neutral-800">Document types</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {types.map((t) => {
            const inBundle =
              bundles.find((b) => b.id === bundleId)?.typeIds.includes(t.id) ?? false;
            return (
              <label key={t.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="document_type_ids"
                  value={t.id}
                  checked={picked.has(t.id) || inBundle}
                  disabled={inBundle}
                  onChange={() => toggle(t.id)}
                  className="size-4 accent-brand-700"
                />
                {t.name}
                {t.isForm ? <span className="text-xs text-neutral-500">(form)</span> : null}
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        {needsYear ? (
          <Field label="Tax year" htmlFor="tax_year" error={errors.tax_year}>
            <Input
              id="tax_year"
              name="tax_year"
              type="number"
              inputMode="numeric"
              min={1990}
              max={2100}
              defaultValue={defaultTaxYear}
            />
          </Field>
        ) : null}
        {needsBusiness ? (
          <Field
            label="Business name"
            htmlFor="business_name"
            error={errors.business_name}
            hint="Used for the business folder in SharePoint."
          >
            <Input id="business_name" name="business_name" maxLength={120} />
          </Field>
        ) : null}
        <Field label="Due date (optional)" htmlFor="due_date" error={errors.due_date}>
          <Input id="due_date" name="due_date" type="date" />
        </Field>
      </div>
      {effective
        .filter((t) => t.prefillTables?.length)
        .map((t) => (
          <FormRows key={t.id} type={t} error={errors[`prefill_${t.id}`]} />
        ))}
      <Field
        label="Note to client (optional)"
        htmlFor="note_to_client"
        error={errors.note_to_client}
        hint="Shown on each request and in the email. Do not include SSNs or account numbers."
      >
        <Textarea id="note_to_client" name="note_to_client" maxLength={1000} />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="notify" defaultChecked className="size-4 accent-brand-700" />
        Email the client that documents are requested
      </label>
      <ActionMessage state={state} />
      <SubmitButton disabled={effective.length === 0} pendingLabel="Requesting…">
        Request {effective.length || ''} document{effective.length === 1 ? '' : 's'}
      </SubmitButton>
    </form>
  );
}

/**
 * "Rows for <form>": the rows Quail Hollow fills in (for example check number, date and
 * amount), pasted from Excel or read from a CSV in this browser. Only the matched columns
 * are sent, as JSON, and the server cleans them again. The CSV file itself is never uploaded.
 */
function FormRows({ type, error }: { type: AssignableType; error?: string }) {
  const tables = type.prefillTables ?? [];
  const [results, setResults] = useState<Record<string, TabularResult>>({});
  const payload = JSON.stringify(
    Object.fromEntries(
      Object.entries(results)
        .filter(([, r]) => r.rows.length)
        .map(([id, r]) => [id, r.rows]),
    ),
  );

  const read = (table: TableField, text: string) =>
    setResults((prev) => ({ ...prev, [table.id]: rowsForTable(text, table) }));

  return (
    <fieldset className="space-y-3 rounded-xl bg-brand-50 p-3">
      <legend className="sr-only">Rows for {type.name}</legend>
      <p className="text-sm font-semibold text-brand-900">Rows for {type.name}</p>
      <input type="hidden" name={`prefill_${type.id}`} value={payload} />
      {tables.map((table) => {
        const cols = officeColumns(table);
        const result = results[table.id];
        const pasteId = `paste_${type.id}_${table.id}`;
        return (
          <div key={table.id} className="space-y-2">
            {tables.length > 1 ? (
              <p className="text-sm font-medium text-neutral-800">{table.label}</p>
            ) : null}
            <label htmlFor={pasteId} className="block text-sm text-neutral-700">
              Paste from Excel ({cols.map((c) => c.label).join(', ')}). Include the header row if
              you have one.
            </label>
            <Textarea
              id={pasteId}
              className="font-mono text-sm"
              placeholder={cols.map((c) => c.label).join('\t')}
              onChange={(e) => read(table, e.target.value)}
            />
            <label className="flex flex-wrap items-center gap-2 text-sm text-neutral-700">
              <span>Or choose a CSV file:</span>
              <input
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
                className="text-sm"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file && file.size <= 2 * 1024 * 1024) read(table, await file.text());
                  e.target.value = '';
                }}
              />
            </label>
            {result ? <RowsPreview table={table} result={result} /> : null}
          </div>
        );
      })}
      {error ? (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function RowsPreview({ table, result }: { table: TableField; result: TabularResult }) {
  const cols = officeColumns(table);
  if (result.rows.length === 0)
    return <p className="text-sm text-red-700">No rows found. Check what you pasted.</p>;
  const show = (row: FormRow, id: string, type: (typeof cols)[number]['type']) =>
    displayValue(type, row[id]);
  return (
    <div className="space-y-1 text-sm" aria-live="polite">
      <p className="font-medium text-emerald-800">
        {result.rows.length} row{result.rows.length === 1 ? '' : 's'} ready
        {result.header ? ' (matched by the header row)' : ' (columns taken in order)'}.
        {result.rows.length > 5 ? ' First 5:' : ''}
      </p>
      <div className="overflow-x-auto">
        <table className="min-w-full text-left text-xs">
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.id} className="px-2 py-1 font-semibold text-neutral-700">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.slice(0, 5).map((row, i) => (
              <tr key={i} className="border-t border-brand-100">
                {cols.map((c) => (
                  <td key={c.id} className="px-2 py-1">
                    {show(row, c.id, c.type)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {result.missing.length ? (
        <p className="text-amber-800">No data for: {result.missing.join(', ')}.</p>
      ) : null}
      {result.ignored.length ? (
        <p className="text-neutral-600">Ignored columns: {result.ignored.join(', ')}.</p>
      ) : null}
    </div>
  );
}
