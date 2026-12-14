import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { accountFor, getClient } from '@/lib/auth/client';
import { assertSameOrigin } from '@/lib/security/origin';
import { serviceSupabase } from '@/lib/supabase/admin';
import { metaFromHeaders } from '@/lib/request-meta';
import { audit } from '@/lib/audit';

const bodySchema = z.object({
  uploadId: z.uuid(),
  reason: z.enum(['network', 'cancelled', 'session_expired', 'rejected', 'other']),
});

/** The browser reports an upload it could not finish, so it does not stay "in progress". */
export async function POST(request: NextRequest) {
  if (!assertSameOrigin(request)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const ctx = await getClient({ allowPhone: true });
  if (!ctx) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_request' }, { status: 400 });

  let query = serviceSupabase()
    .from('uploads')
    .update({ status: 'failed', failure_reason: `client_${parsed.data.reason}` })
    .eq('id', parsed.data.uploadId)
    .in(
      'client_id',
      ctx.accounts.map((a) => a.id),
    )
    .eq('status', 'pending');
  // A phone session may only touch uploads for its own request.
  if (ctx.phoneRequestId) query = query.eq('request_id', ctx.phoneRequestId);
  const { data } = await query.select('id, request_id, client_id').maybeSingle();

  if (data) {
    await audit({
      actorType: 'client',
      actorId: accountFor(ctx, data.client_id)?.accessId ?? ctx.person.id,
      action: 'upload.failed',
      targetType: 'upload',
      targetId: data.id,
      metadata: { reason: parsed.data.reason, request_id: data.request_id },
      meta: metaFromHeaders(request.headers),
    });
  }
  return NextResponse.json({ ok: true });
}
