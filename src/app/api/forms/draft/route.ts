import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { accountFor, getClient } from '@/lib/auth/client';
import { assertSameOrigin } from '@/lib/security/origin';
import { hitLimit, LIMITS } from '@/lib/security/rate-limit';
import { serviceSupabase } from '@/lib/supabase/admin';
import { metaFromHeaders } from '@/lib/request-meta';
import { audit } from '@/lib/audit';
import { log } from '@/lib/log';
import type { Json } from '@/lib/db/types';
import { draftSafeValues, parseFormSchema } from '@/lib/forms/schema';

/** Largest draft accepted (the database allows 256 KB; JSON escaping can add a little). */
const MAX_BODY_BYTES = 300 * 1024;
const MAX_DRAFT_BYTES = 256 * 1024;

const bodySchema = z.object({
  requestId: z.uuid(),
  data: z.record(z.string(), z.unknown()),
});

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

/**
 * Saves a form in progress so the client can finish later. The browser already removed
 * Social Security numbers and fields marked Protected; they are removed again here with
 * draftSafeValues, so they can never be stored. Answers are never logged or audited: the
 * audit log records only that a draft was saved, by ID.
 */
export async function POST(request: NextRequest) {
  if (!assertSameOrigin(request)) return fail(403, 'forbidden');
  const ctx = await getClient();
  if (!ctx) return fail(401, 'unauthorized');

  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return fail(413, 'too_large');
  let input: z.infer<typeof bodySchema>;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return fail(413, 'too_large');
    const parsed = bodySchema.safeParse(JSON.parse(text));
    if (!parsed.success) return fail(400, 'invalid_request');
    input = parsed.data;
  } catch {
    return fail(400, 'invalid_request');
  }

  if (!(await hitLimit(LIMITS.formDraftPerUser, ctx.userId))) return fail(429, 'rate_limited');

  // Ownership: read the request through row level security as the signed-in client.
  const { data: req } = await ctx.supabase
    .from('document_requests')
    .select('id, client_id, status, document_type_id')
    .eq('id', input.requestId)
    .maybeSingle();
  const account = req ? accountFor(ctx, req.client_id) : null;
  if (!req || !account) return fail(404, 'not_found');
  if (req.status !== 'requested' && req.status !== 'redo') return fail(409, 'request_closed');

  const db = serviceSupabase();
  const { data: type } = await db
    .from('document_types')
    .select('kind, form_schema')
    .eq('id', req.document_type_id)
    .maybeSingle();
  if (!type || type.kind !== 'form') return fail(400, 'not_a_form');
  const parsedForm = parseFormSchema(type.form_schema);
  if (!parsedForm.ok) return fail(409, 'not_ready');

  const safe = draftSafeValues(parsedForm.schema, input.data);
  if (JSON.stringify(safe).length > MAX_DRAFT_BYTES) return fail(413, 'too_large');

  const savedAt = new Date().toISOString();
  const { error } = await db.from('form_drafts').upsert(
    {
      request_id: req.id,
      client_id: req.client_id,
      data: safe as Json,
      updated_by: account.accessId,
      updated_at: savedAt,
    },
    { onConflict: 'request_id' },
  );
  if (error) {
    log.error('form.draft_save_failed', { requestId: req.id, reason: error.code ?? 'unknown' });
    return fail(500, 'server_error');
  }

  // Autosave runs often; record it in the audit log at most every 10 minutes per person.
  if (await hitLimit(LIMITS.formDraftAudit, `${req.id}:${ctx.userId}`)) {
    await audit({
      actorType: 'client',
      actorId: account.accessId,
      action: 'form.draft_saved',
      targetType: 'request',
      targetId: req.id,
      meta: metaFromHeaders(request.headers),
    });
  }

  return NextResponse.json({ ok: true, savedAt });
}
