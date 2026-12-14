'use client';

import { useMemo, useState, type ReactNode } from 'react';
import {
  COLUMN_TYPES,
  COLUMN_TYPE_LABELS,
  FIELD_TYPES,
  FIELD_TYPE_LABELS,
  FORM_LIMITS,
  idFromLabel,
  initialValues,
  listedRowCounts,
  parseFormSchema,
  prefillTables,
  starterForm,
  type ColumnType,
  type FieldType,
  type FormPrefill,
  type FormRow,
  type FormSchema,
  type StarterFormKey,
} from '@/lib/forms/schema';
import { FormFiller } from '@/components/forms/form-filler';
import { Alert, Button, Input, Select, Textarea, cx } from '@/components/ui';

/**
 * Builds a form's questions for a document type with kind = 'form'. The result is posted as
 * hidden JSON (form_schema) and validated again on the server with parseFormSchema.
 *
 * Every question, section question and column carries a private `_key` (stable React key)
 * and `_fresh` (added in this session). IDs of fresh items follow their label; IDs of saved
 * items never change, so drafts and rows already sent keep matching.
 */

interface Meta {
  _key: string;
  _fresh?: boolean;
}
interface BSimple extends Meta {
  id: string;
  type: FieldType;
  label: string;
  help?: string;
  required?: boolean;
  sensitive?: boolean;
  options?: string[];
}
interface BColumn extends Meta {
  id: string;
  label: string;
  type: ColumnType;
  source: 'office' | 'client';
  required?: boolean;
  options?: string[];
}
interface BGroup extends Meta {
  id: string;
  type: 'group';
  label: string;
  help?: string;
  repeat?: boolean;
  itemLabel?: string;
  min?: number;
  max?: number;
  fields: BSimple[];
}
interface BTable extends Meta {
  id: string;
  type: 'table';
  label: string;
  help?: string;
  columns: BColumn[];
  allowAddRows?: boolean;
}
type BField = BSimple | BGroup | BTable;

let counter = 0;
const newKey = () => `k${++counter}`;

function withKeys(schema: FormSchema | null): BField[] {
  return (schema?.fields ?? []).map((f): BField => {
    if (f.type === 'group')
      return { ...f, _key: newKey(), fields: f.fields.map((s) => ({ ...s, _key: newKey() })) };
    if (f.type === 'table')
      return { ...f, _key: newKey(), columns: f.columns.map((c) => ({ ...c, _key: newKey() })) };
    return { ...f, _key: newKey() };
  });
}

/** The schema without builder-only keys. */
function serialize(fields: BField[]): string {
  return JSON.stringify({ version: 1, fields }, (k, v) => (k.startsWith('_') ? undefined : v));
}

function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

function optionsText(options: string[] | undefined): string {
  return (options ?? []).join('\n');
}

function parseOptions(text: string): string[] {
  return text
    .split('\n')
    .map((o) => o.trim())
    .filter(Boolean)
    .slice(0, FORM_LIMITS.options);
}

/** Example rows for the preview, so Aleida sees the office columns filled in. */
function samplePrefill(schema: FormSchema): FormPrefill {
  const out: FormPrefill = {};
  const today = new Date();
  for (const t of prefillTables(schema)) {
    out[t.id] = [0, 1, 2].map((i) => {
      const row: FormRow = {};
      for (const c of t.columns.filter((col) => col.source === 'office')) {
        const day = new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10);
        row[c.id] =
          c.type === 'date'
            ? day
            : c.type === 'currency'
              ? (125.5 * (i + 1)).toFixed(2)
              : c.type === 'number'
                ? String(i + 1)
                : c.type === 'select'
                  ? (c.options?.[0] ?? '')
                  : /#|number|no\b/i.test(c.label)
                    ? String(1001 + i)
                    : `Sample ${i + 1}`;
      }
      return row;
    });
  }
  return out;
}

const SIMPLE_TYPES = FIELD_TYPES;

export function FormBuilder({
  initial,
  title,
  error,
}: {
  initial: FormSchema | null;
  title: string;
  error?: string;
}) {
  const [fields, setFields] = useState<BField[]>(() => withKeys(initial));
  const [tab, setTab] = useState<'build' | 'preview'>('build');
  const [addType, setAddType] = useState<FieldType | 'group' | 'table'>('text');

  const json = useMemo(() => serialize(fields), [fields]);
  const result = useMemo(() => parseFormSchema(JSON.parse(json)), [json]);
  const topIds = fields.map((f) => f.id);

  function update(index: number, next: BField) {
    setFields((list) => list.map((f, i) => (i === index ? next : f)));
  }

  function relabel<T extends Meta & { id: string; label: string }>(
    item: T,
    label: string,
    taken: string[],
  ): T {
    if (!item._fresh) return { ...item, label };
    const others = taken.filter((t) => t !== item.id);
    return { ...item, label, id: idFromLabel(label || 'question', others) };
  }

  function start(key: StarterFormKey | 'blank') {
    if (
      fields.length &&
      !window.confirm('Replace the questions on this form? This cannot be undone here.')
    )
      return;
    if (key === 'blank') {
      setFields([]);
      return;
    }
    // A starter's questions are new here, so their IDs may still follow their labels.
    setFields(
      withKeys(starterForm(key)).map((f) => ({
        ...f,
        _fresh: true,
        ...(f.type === 'group' ? { fields: f.fields.map((s) => ({ ...s, _fresh: true })) } : {}),
        ...(f.type === 'table' ? { columns: f.columns.map((c) => ({ ...c, _fresh: true })) } : {}),
      })) as BField[],
    );
  }

  function add() {
    if (fields.length >= FORM_LIMITS.fields) return;
    const label = FIELD_TYPE_LABELS[addType];
    const id = idFromLabel(label, topIds);
    let field: BField;
    if (addType === 'group') {
      field = {
        _key: newKey(),
        _fresh: true,
        id,
        type: 'group',
        label: 'New section',
        repeat: true,
        itemLabel: 'Item',
        min: 1,
        max: 10,
        fields: [
          { _key: newKey(), _fresh: true, id: 'name', type: 'text', label: 'Name', required: true },
        ],
      };
    } else if (addType === 'table') {
      field = {
        _key: newKey(),
        _fresh: true,
        id,
        type: 'table',
        label: 'New table',
        allowAddRows: true,
        columns: [
          {
            _key: newKey(),
            _fresh: true,
            id: 'item',
            label: 'Item',
            type: 'text',
            source: 'office',
            required: true,
          },
          {
            _key: newKey(),
            _fresh: true,
            id: 'details',
            label: 'Details',
            type: 'text',
            source: 'client',
            required: true,
          },
        ],
      };
    } else {
      field = {
        _key: newKey(),
        _fresh: true,
        id,
        type: addType,
        label: addType === 'info' ? 'Instructions' : '',
        required: addType !== 'info',
        ...(addType === 'select' ? { options: ['Option 1', 'Option 2'] } : {}),
      };
    }
    setFields((list) => [...list, field]);
  }

  return (
    <div className="space-y-4">
      <input type="hidden" name="form_schema" value={json} />
      <div role="tablist" aria-label="Form" className="flex gap-2">
        {(['build', 'preview'] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cx(
              'min-h-11 rounded-xl px-4 text-sm font-medium ring-1',
              tab === t
                ? 'bg-brand-700 text-white ring-brand-700'
                : 'bg-white text-brand-800 ring-brand-200',
            )}
          >
            {t === 'build' ? 'Questions' : 'Preview as client'}
          </button>
        ))}
      </div>

      {error ? <Alert tone="error">{error}</Alert> : null}

      {tab === 'preview' ? (
        result.ok ? (
          <div
            className="rounded-2xl bg-brand-50 p-4"
            // The preview sits inside the document type form: Enter in a preview answer must
            // not save the document type.
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT')
                e.preventDefault();
            }}
          >
            <FormFiller
              key={json}
              mode="preview"
              schema={result.schema}
              initial={initialValues(result.schema, samplePrefill(result.schema))}
              listed={listedRowCounts(samplePrefill(result.schema))}
              title={title || 'Form'}
              clientName="Sample Client"
              submittedBy="Sample Client"
            />
          </div>
        ) : (
          <Alert tone="warning" title="Fix the form to preview it">
            {result.error}
          </Alert>
        )
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => start('dependents')}>
              Start from Dependent card
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => start('check_register')}
            >
              Start from Check register
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => start('blank')}>
              Blank
            </Button>
          </div>

          {fields.length === 0 ? (
            <p className="rounded-xl border border-dashed border-neutral-300 p-4 text-sm text-neutral-600">
              No questions yet. Start from a ready-made form above, or add a question below.
            </p>
          ) : null}

          <ol className="space-y-3">
            {fields.map((f, i) => (
              <li key={f._key}>
                <Card
                  title={`${i + 1}. ${FIELD_TYPE_LABELS[f.type]}`}
                  onUp={i > 0 ? () => setFields((l) => move(l, i, i - 1)) : undefined}
                  onDown={
                    i < fields.length - 1 ? () => setFields((l) => move(l, i, i + 1)) : undefined
                  }
                  onRemove={() => setFields((l) => l.filter((_, j) => j !== i))}
                >
                  {f.type === 'group' ? (
                    <GroupEditor
                      group={f}
                      onChange={(g) => update(i, g)}
                      relabel={(label) => update(i, relabel(f, label, topIds))}
                      relabelSub={relabel}
                    />
                  ) : f.type === 'table' ? (
                    <TableEditor
                      table={f}
                      onChange={(t) => update(i, t)}
                      relabel={(label) => update(i, relabel(f, label, topIds))}
                      relabelColumn={relabel}
                    />
                  ) : (
                    <SimpleEditor
                      field={f}
                      onChange={(s) => update(i, s)}
                      relabel={(label) => update(i, relabel(f, label, topIds))}
                    />
                  )}
                </Card>
              </li>
            ))}
          </ol>

          <div className="flex flex-wrap items-end gap-2 rounded-xl bg-brand-50 p-3">
            <label className="flex-1 space-y-1 text-sm font-medium text-neutral-800">
              <span>Add a question</span>
              <Select
                value={addType}
                onChange={(e) => setAddType(e.target.value as FieldType | 'group' | 'table')}
              >
                {[...SIMPLE_TYPES, 'group' as const, 'table' as const].map((t) => (
                  <option key={t} value={t}>
                    {FIELD_TYPE_LABELS[t]}
                  </option>
                ))}
              </Select>
            </label>
            <Button
              type="button"
              variant="secondary"
              onClick={add}
              disabled={fields.length >= FORM_LIMITS.fields}
            >
              Add
            </Button>
          </div>

          <div aria-live="polite">
            {result.ok ? (
              <p className="text-sm text-emerald-800">✓ The form is ready to save.</p>
            ) : (
              <p className="text-sm text-red-700">{result.error}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Card({
  title,
  onUp,
  onDown,
  onRemove,
  children,
}: {
  title: string;
  onUp?: () => void;
  onDown?: () => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-3 rounded-xl bg-white p-3 ring-1 ring-neutral-200">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-brand-900">{title}</p>
        <div className="flex gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onUp}
            disabled={!onUp}
            aria-label="Move up"
          >
            ↑
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDown}
            disabled={!onDown}
            aria-label="Move down"
          >
            ↓
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>
      {children}
    </div>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm font-medium text-neutral-800">
      <span>{label}</span>
      {children}
    </label>
  );
}

function Check({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-brand-700"
      />
      {label}
    </label>
  );
}

function SimpleEditor({
  field,
  onChange,
  relabel,
  types = FIELD_TYPES,
}: {
  field: BSimple;
  onChange: (f: BSimple) => void;
  relabel: (label: string) => void;
  types?: readonly FieldType[];
}) {
  const info = field.type === 'info';
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
        <Labelled
          label={info ? 'Heading' : field.type === 'certify' ? 'Statement to confirm' : 'Question'}
        >
          <Input
            value={field.label}
            maxLength={FORM_LIMITS.label}
            onChange={(e) => relabel(e.target.value)}
          />
        </Labelled>
        <Labelled label="Type">
          <Select
            value={field.type}
            onChange={(e) => {
              const type = e.target.value as FieldType;
              onChange({
                ...field,
                type,
                options:
                  type === 'select'
                    ? field.options?.length
                      ? field.options
                      : ['Option 1']
                    : undefined,
              });
            }}
          >
            {types.map((t) => (
              <option key={t} value={t}>
                {FIELD_TYPE_LABELS[t]}
              </option>
            ))}
          </Select>
        </Labelled>
      </div>
      <Labelled label={info ? 'Instructions' : 'Help text (optional)'}>
        <Textarea
          value={field.help ?? ''}
          maxLength={FORM_LIMITS.help}
          className="min-h-16"
          onChange={(e) => onChange({ ...field, help: e.target.value || undefined })}
        />
      </Labelled>
      {field.type === 'select' ? (
        <Labelled label="Choices (one per line)">
          <Textarea
            value={optionsText(field.options)}
            onChange={(e) => onChange({ ...field, options: e.target.value.split('\n') })}
            onBlur={(e) => onChange({ ...field, options: parseOptions(e.target.value) })}
          />
        </Labelled>
      ) : null}
      {!info ? (
        <div className="flex flex-wrap gap-4">
          <Check
            label="Required"
            checked={!!field.required}
            onChange={(v) => onChange({ ...field, required: v })}
          />
          {field.type === 'text' || field.type === 'textarea' ? (
            <Check
              label="Protected (never saved in a draft)"
              checked={!!field.sensitive}
              onChange={(v) => onChange({ ...field, sensitive: v })}
            />
          ) : null}
          {field.type === 'ssn' ? (
            <p className="text-sm text-neutral-600">Always protected: never saved in a draft.</p>
          ) : null}
        </div>
      ) : null}
      <p className="text-xs text-neutral-500">ID: {field.id}</p>
    </div>
  );
}

function GroupEditor({
  group,
  onChange,
  relabel,
  relabelSub,
}: {
  group: BGroup;
  onChange: (g: BGroup) => void;
  relabel: (label: string) => void;
  relabelSub: <T extends Meta & { id: string; label: string }>(
    item: T,
    label: string,
    taken: string[],
  ) => T;
}) {
  const subIds = group.fields.map((s) => s.id);
  const [addType, setAddType] = useState<FieldType>('text');
  const setSub = (j: number, s: BSimple) =>
    onChange({ ...group, fields: group.fields.map((x, k) => (k === j ? s : x)) });
  return (
    <div className="space-y-3">
      <Labelled label="Section title">
        <Input
          value={group.label}
          maxLength={FORM_LIMITS.label}
          onChange={(e) => relabel(e.target.value)}
        />
      </Labelled>
      <Labelled label="Help text (optional)">
        <Textarea
          value={group.help ?? ''}
          className="min-h-16"
          onChange={(e) => onChange({ ...group, help: e.target.value || undefined })}
        />
      </Labelled>
      <Check
        label="The client can repeat this section (for example one card per dependent)"
        checked={!!group.repeat}
        onChange={(v) => onChange({ ...group, repeat: v })}
      />
      {group.repeat ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <Labelled label="Each one is called">
            <Input
              value={group.itemLabel ?? ''}
              placeholder="Dependent"
              maxLength={FORM_LIMITS.itemLabel}
              onChange={(e) => onChange({ ...group, itemLabel: e.target.value || undefined })}
            />
          </Labelled>
          <Labelled label="At least">
            <Input
              type="number"
              min={0}
              max={FORM_LIMITS.groupItems}
              value={group.min ?? 1}
              onChange={(e) =>
                onChange({ ...group, min: Math.max(0, Number(e.target.value) || 0) })
              }
            />
          </Labelled>
          <Labelled label="At most">
            <Input
              type="number"
              min={1}
              max={FORM_LIMITS.groupItems}
              value={group.max ?? FORM_LIMITS.groupItems}
              onChange={(e) =>
                onChange({
                  ...group,
                  max: Math.min(FORM_LIMITS.groupItems, Math.max(1, Number(e.target.value) || 1)),
                })
              }
            />
          </Labelled>
        </div>
      ) : null}
      <div className="space-y-2 border-l-4 border-brand-100 pl-3">
        <p className="text-sm font-semibold text-neutral-800">Questions in this section</p>
        {group.fields.map((s, j) => (
          <Card
            key={s._key}
            title={`${j + 1}. ${FIELD_TYPE_LABELS[s.type]}`}
            onUp={
              j > 0 ? () => onChange({ ...group, fields: move(group.fields, j, j - 1) }) : undefined
            }
            onDown={
              j < group.fields.length - 1
                ? () => onChange({ ...group, fields: move(group.fields, j, j + 1) })
                : undefined
            }
            onRemove={() => onChange({ ...group, fields: group.fields.filter((_, k) => k !== j) })}
          >
            <SimpleEditor
              field={s}
              onChange={(next) => setSub(j, next)}
              relabel={(label) => setSub(j, relabelSub(s, label, subIds))}
            />
          </Card>
        ))}
        {group.fields.length < FORM_LIMITS.subFields ? (
          <div className="flex flex-wrap items-end gap-2">
            <Labelled label="Add a question to this section">
              <Select value={addType} onChange={(e) => setAddType(e.target.value as FieldType)}>
                {FIELD_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {FIELD_TYPE_LABELS[t]}
                  </option>
                ))}
              </Select>
            </Labelled>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() =>
                onChange({
                  ...group,
                  fields: [
                    ...group.fields,
                    {
                      _key: newKey(),
                      _fresh: true,
                      id: idFromLabel(FIELD_TYPE_LABELS[addType], subIds),
                      type: addType,
                      label: '',
                      required: addType !== 'info',
                      ...(addType === 'select' ? { options: ['Option 1', 'Option 2'] } : {}),
                    },
                  ],
                })
              }
            >
              Add
            </Button>
          </div>
        ) : null}
      </div>
      <p className="text-xs text-neutral-500">ID: {group.id}</p>
    </div>
  );
}

function TableEditor({
  table,
  onChange,
  relabel,
  relabelColumn,
}: {
  table: BTable;
  onChange: (t: BTable) => void;
  relabel: (label: string) => void;
  relabelColumn: <T extends Meta & { id: string; label: string }>(
    item: T,
    label: string,
    taken: string[],
  ) => T;
}) {
  const colIds = table.columns.map((c) => c.id);
  const setCol = (j: number, c: BColumn) =>
    onChange({ ...table, columns: table.columns.map((x, k) => (k === j ? c : x)) });
  return (
    <div className="space-y-3">
      <Labelled label="Table title">
        <Input
          value={table.label}
          maxLength={FORM_LIMITS.label}
          onChange={(e) => relabel(e.target.value)}
        />
      </Labelled>
      <Labelled label="Help text (optional)">
        <Textarea
          value={table.help ?? ''}
          className="min-h-16"
          onChange={(e) => onChange({ ...table, help: e.target.value || undefined })}
        />
      </Labelled>
      <Check
        label="The client can add rows"
        checked={!!table.allowAddRows}
        onChange={(v) => onChange({ ...table, allowAddRows: v })}
      />
      <p className="text-xs text-neutral-600">
        Columns filled by Quail Hollow are pasted in when you request the form (from Excel or a
        CSV). The client sees them but cannot change them, and fills in the client columns.
      </p>
      <div className="space-y-2 border-l-4 border-brand-100 pl-3">
        {table.columns.map((c, j) => (
          <Card
            key={c._key}
            title={`Column ${j + 1}`}
            onUp={
              j > 0
                ? () => onChange({ ...table, columns: move(table.columns, j, j - 1) })
                : undefined
            }
            onDown={
              j < table.columns.length - 1
                ? () => onChange({ ...table, columns: move(table.columns, j, j + 1) })
                : undefined
            }
            onRemove={() =>
              onChange({ ...table, columns: table.columns.filter((_, k) => k !== j) })
            }
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <Labelled label="Column name">
                <Input
                  value={c.label}
                  maxLength={FORM_LIMITS.label}
                  onChange={(e) => setCol(j, relabelColumn(c, e.target.value, colIds))}
                />
              </Labelled>
              <Labelled label="Type">
                <Select
                  value={c.type}
                  onChange={(e) => {
                    const type = e.target.value as ColumnType;
                    setCol(j, {
                      ...c,
                      type,
                      options:
                        type === 'select'
                          ? c.options?.length
                            ? c.options
                            : ['Option 1']
                          : undefined,
                    });
                  }}
                >
                  {COLUMN_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {COLUMN_TYPE_LABELS[t]}
                    </option>
                  ))}
                </Select>
              </Labelled>
              <Labelled label="Filled by">
                <Select
                  value={c.source}
                  onChange={(e) =>
                    setCol(j, { ...c, source: e.target.value as 'office' | 'client' })
                  }
                >
                  <option value="office">Quail Hollow</option>
                  <option value="client">Client</option>
                </Select>
              </Labelled>
            </div>
            {c.type === 'select' ? (
              <Labelled label="Choices (one per line)">
                <Textarea
                  value={optionsText(c.options)}
                  onChange={(e) => setCol(j, { ...c, options: e.target.value.split('\n') })}
                  onBlur={(e) => setCol(j, { ...c, options: parseOptions(e.target.value) })}
                />
              </Labelled>
            ) : null}
            <div className="flex flex-wrap items-center gap-4">
              <Check
                label="Required"
                checked={!!c.required}
                onChange={(v) => setCol(j, { ...c, required: v })}
              />
              <p className="text-xs text-neutral-500">ID: {c.id}</p>
            </div>
          </Card>
        ))}
        {table.columns.length < FORM_LIMITS.columns ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              onChange({
                ...table,
                columns: [
                  ...table.columns,
                  {
                    _key: newKey(),
                    _fresh: true,
                    id: idFromLabel('column', colIds),
                    label: '',
                    type: 'text',
                    source: 'client',
                    required: true,
                  },
                ],
              })
            }
          >
            Add a column
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-neutral-500">ID: {table.id}</p>
    </div>
  );
}
