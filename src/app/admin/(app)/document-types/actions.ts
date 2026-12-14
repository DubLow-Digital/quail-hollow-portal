'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/admin';
import { audit } from '@/lib/audit';
import { invalid, str, strs, UUID_RE, type ActionState } from '@/lib/actions';
import { SUPPORTED_MIME_TYPES } from '@/lib/files/types';
import { NamingTemplateError, validateNamingTemplate } from '@/lib/naming/filename';
import { FolderPathError, validateSubfolderTemplate } from '@/lib/naming/folders';
import { parseFormSchema } from '@/lib/forms/schema';
import type { DocumentKind, Json } from '@/lib/db/types';
import { requestMeta } from '@/lib/request-meta';
import { serviceSupabase } from '@/lib/supabase/admin';

const schema = z.object({
  name: z.string().trim().min(1, 'Name is required.').max(120),
  description: z.string().trim().max(1000),
  slug_for_filename: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,40}$/, 'Letters, digits and hyphens only (max 40).'),
  naming_template: z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      try {
        validateNamingTemplate(value);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          message: err instanceof NamingTemplateError ? err.message : 'Invalid template.',
        });
      }
    }),
  target_subfolder: z
    .string()
    .trim()
    .max(300)
    .superRefine((value, ctx) => {
      try {
        validateSubfolderTemplate(value);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          message: err instanceof FolderPathError ? err.message : 'Invalid folder.',
        });
      }
    }),
  accepted_mime: z
    .array(z.string().refine((m) => SUPPORTED_MIME_TYPES.includes(m), 'Unsupported type.'))
    .min(1, 'Choose at least one file type.'),
  max_mb: z.coerce.number().int().min(1).max(250),
  requires_year: z.boolean(),
  requires_front_back: z.boolean(),
  active: z.boolean(),
  sort_order: z.coerce.number().int().min(0).max(10000),
});

/** A form is always sent as one PDF the client's browser builds. */
const FORM_FILE_RULES = {
  accepted_mime: ['application/pdf'],
  max_mb: 20,
  requires_front_back: false,
};

function read(form: FormData, kind: 'upload' | 'form') {
  if (kind === 'form') {
    for (const [key, value] of Object.entries(FORM_FILE_RULES)) {
      form.delete(key);
      for (const v of Array.isArray(value) ? value : [value])
        form.append(key, typeof v === 'boolean' ? (v ? 'on' : '') : String(v));
    }
  }
  return schema.safeParse({
    name: str(form, 'name'),
    description: str(form, 'description'),
    slug_for_filename: str(form, 'slug_for_filename'),
    naming_template: str(form, 'naming_template'),
    target_subfolder: str(form, 'target_subfolder').replace(/^\/+|\/+$/g, ''),
    accepted_mime: strs(form, 'accepted_mime'),
    max_mb: str(form, 'max_mb'),
    requires_year: form.get('requires_year') === 'on',
    requires_front_back: form.get('requires_front_back') === 'on',
    active: form.get('active') === 'on',
    sort_order: str(form, 'sort_order') || '100',
  });
}

export async function saveDocumentTypeAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  const admin = await requireAdmin();
  const id = str(form, 'id');
  if (id && !UUID_RE.test(id)) return { ok: false, message: 'Unknown document type.' };
  const kind: DocumentKind = str(form, 'kind') === 'form' ? 'form' : 'upload';
  const parsed = read(form, kind);
  if (!parsed.success) return invalid(parsed.error);

  let formSchema: Json | null = null;
  if (kind === 'form') {
    let raw: unknown;
    try {
      raw = JSON.parse(str(form, 'form_schema') || 'null');
    } catch {
      raw = null;
    }
    const result = parseFormSchema(raw);
    if (!result.ok) return { ok: false, fieldErrors: { form_schema: result.error } };
    formSchema = result.schema as Json;
    if (JSON.stringify(formSchema).length > 60_000)
      return {
        ok: false,
        fieldErrors: { form_schema: 'This form is too long. Remove some questions.' },
      };
  }
  const values = { ...parsed.data, kind, form_schema: formSchema };
  const db = serviceSupabase();

  // Switching between file upload and form would change requests clients are working on.
  if (id) {
    const { data: current } = await db
      .from('document_types')
      .select('kind')
      .eq('id', id)
      .maybeSingle();
    if (!current) return { ok: false, message: 'Unknown document type.' };
    if (current.kind !== kind) {
      const { count } = await db
        .from('document_requests')
        .select('id', { count: 'exact', head: true })
        .eq('document_type_id', id)
        .neq('status', 'accepted');
      if (count)
        return {
          ok: false,
          fieldErrors: {
            kind: `This type has ${count} open request${count === 1 ? '' : 's'}. Accept or remove ${count === 1 ? 'it' : 'them'} before switching between file upload and form.`,
          },
        };
    }
  }

  const { data: clash } = await db
    .from('document_types')
    .select('id')
    .ilike('name', parsed.data.name.replace(/[%_\\]/g, '\\$&'))
    .maybeSingle();
  if (clash && clash.id !== id)
    return { ok: false, fieldErrors: { name: 'That name is already used.' } };

  let savedId = id;
  if (id) {
    const { error } = await db.from('document_types').update(values).eq('id', id);
    if (error) return { ok: false, message: 'Could not save. Please try again.' };
  } else {
    const { data, error } = await db.from('document_types').insert(values).select('id').single();
    if (error || !data) return { ok: false, message: 'Could not save. Please try again.' };
    savedId = data.id;
  }

  await audit({
    actorType: 'admin',
    actorId: admin.aid,
    action: id ? 'document_type.updated' : 'document_type.created',
    targetType: 'document_type',
    targetId: savedId,
    meta: await requestMeta(),
  });
  revalidatePath('/admin/document-types');
  if (!id) redirect('/admin/document-types?saved=1');
  return { ok: true, message: 'Saved.' };
}
