import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { accountFor, getClient, mayUseRequest } from '@/lib/auth/client';
import { namingNames } from '@/lib/clients/accounts';
import { assertSameOrigin } from '@/lib/security/origin';
import { hitLimit, LIMITS } from '@/lib/security/rate-limit';
import { serviceSupabase } from '@/lib/supabase/admin';
import { metaFromHeaders } from '@/lib/request-meta';
import { audit } from '@/lib/audit';
import { log } from '@/lib/log';
import { graphEnv } from '@/lib/env';
import { ensureSharePointLocation } from '@/lib/graph/location';
import { MAX_PAGE_COUNT, canonicalExtension, checkFileAgainstRules } from '@/lib/files/types';
import {
  NamingTemplateError,
  PATH_BUDGET_BELOW_CLIENT_ROOT,
  buildFilename,
  filenameBudget,
} from '@/lib/naming/filename';
import { FolderPathError, resolveSubfolder } from '@/lib/naming/folders';
import { createUploadSession, ensureFolderPath } from '@/lib/graph/drive';
import { GraphError } from '@/lib/graph/client';
import { DEFAULT_CHUNK_SIZE } from '@/lib/upload/chunked-upload';

const bodySchema = z.object({
  requestId: z.uuid(),
  mime: z.string().trim().toLowerCase().max(100),
  size: z
    .number()
    .int()
    .positive()
    .max(250 * 1024 * 1024),
  pageCount: z.number().int().min(1).max(MAX_PAGE_COUNT).optional(),
  captureMethod: z.enum(['photo', 'scan', 'file', 'form']),
  originalName: z.string().max(255).optional(),
});

const UPLOADABLE = new Set(['requested', 'redo', 'uploaded']);

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

/**
 * Step 3 of the upload flow. The server decides the filename and folder from the request
 * record, validates the file against the document type, makes sure the folder exists, and
 * returns a one-time Graph upload URL. The client never chooses the name or location.
 */
export async function POST(request: NextRequest) {
  if (!assertSameOrigin(request)) return fail(403, 'forbidden');
  // A phone from a "continue on your phone" code may upload, to its own request only.
  const ctx = await getClient({ allowPhone: true });
  if (!ctx) return fail(401, 'unauthorized');
  await ensureSharePointLocation();

  let input: z.infer<typeof bodySchema>;
  try {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return fail(400, 'invalid_request');
    input = parsed.data;
  } catch {
    return fail(400, 'invalid_request');
  }
  if (!mayUseRequest(ctx, input.requestId)) return fail(403, 'forbidden');

  if (!(await hitLimit(LIMITS.uploadStartPerClient, ctx.userId))) return fail(429, 'rate_limited');

  // Ownership: read the request through RLS as the signed-in client.
  const { data: req } = await ctx.supabase
    .from('document_requests')
    .select(
      'id, client_id, status, document_type_id, tax_year, business_name, period_start, period_end, series',
    )
    .eq('id', input.requestId)
    .maybeSingle();
  // The request may belong to any account this person can see (household or a business).
  const account = req ? accountFor(ctx, req.client_id) : null;
  if (!req || !account) return fail(404, 'not_found');
  if (!UPLOADABLE.has(req.status)) return fail(409, 'request_closed');

  const db = serviceSupabase();
  const [{ data: type }, { data: client }] = await Promise.all([
    db
      .from('document_types')
      .select('slug_for_filename, naming_template, target_subfolder, accepted_mime, max_mb, kind')
      .eq('id', req.document_type_id)
      .maybeSingle(),
    db
      .from('clients')
      .select(
        'first_name, last_name, kind, business_name, sharepoint_folder_id, sharepoint_folder_path, sharepoint_drive_id',
      )
      .eq('id', req.client_id)
      .maybeSingle(),
  ]);
  if (!type || !client) return fail(404, 'not_found');
  if (!client.sharepoint_folder_id || client.sharepoint_drive_id !== graphEnv().SP_DRIVE_ID) {
    return fail(409, 'not_ready');
  }

  if (input.captureMethod === 'scan' && input.mime !== 'application/pdf')
    return fail(400, 'type_not_allowed');
  // A form is sent only as the PDF its page builds, and a file only through the upload
  // screen. A submitted form is locked until Quail Hollow asks for a redo.
  const isForm = type.kind === 'form';
  if ((input.captureMethod === 'form') !== isForm) return fail(400, 'type_not_allowed');
  if (isForm && input.mime !== 'application/pdf') return fail(400, 'type_not_allowed');
  if (isForm && req.status === 'uploaded') return fail(409, 'already_submitted');
  const fileError = checkFileAgainstRules(
    {
      mime: input.mime,
      sizeBytes: input.size,
      originalName: input.originalName,
      pageCount: input.pageCount,
    },
    { acceptedMime: type.accepted_mime, maxMb: type.max_mb },
  );
  if (fileError) return fail(400, fileError);

  let filename: string;
  let segments: string[];
  try {
    // A business account's files are named for the business and go in its own folder.
    const businessName = client.kind === 'business' ? client.business_name : req.business_name;
    // A repeating request names its period, and its {year} folder is the year the period
    // ends in (December's payroll sent in January still goes in December's year).
    const period =
      req.period_start && req.period_end ? { start: req.period_start, end: req.period_end } : null;
    segments = resolveSubfolder(type.target_subfolder, {
      taxYear: req.tax_year,
      businessName,
      accountKind: client.kind,
      now: period ? new Date(`${period.end}T12:00:00Z`) : undefined,
    });
    // Short enough that the whole path still opens on Windows through OneDrive.
    const folderPath = [client.sharepoint_folder_path ?? '', ...segments].filter(Boolean).join('/');
    filename = buildFilename(
      type.naming_template,
      {
        ...namingNames(client),
        docSlug: type.slug_for_filename,
        taxYear: req.tax_year,
        businessName,
        period,
        series: req.series,
        extension: canonicalExtension(input.mime),
        date: new Date(),
      },
      { maxLength: filenameBudget(folderPath) },
    );
    const pathLength = folderPath.length + 1 + filename.length;
    if (pathLength > PATH_BUDGET_BELOW_CLIENT_ROOT) {
      // Lengths only: never the names or the path.
      log.warn('upload.long_path', { requestId: req.id, pathLength });
    }
  } catch (err) {
    if (err instanceof NamingTemplateError || err instanceof FolderPathError) {
      log.error('upload.config_error', { requestId: req.id, reason: err.name });
      return fail(409, 'not_ready');
    }
    throw err;
  }

  let folderId: string;
  let uploadUrl: string;
  let expiresAt: string;
  let step: 'folder' | 'session' = 'folder';
  try {
    const folder = await ensureFolderPath(client.sharepoint_folder_id, segments);
    folderId = folder.id;
    step = 'session';
    const session = await createUploadSession(folderId, filename);
    uploadUrl = session.uploadUrl;
    expiresAt = session.expirationDateTime;
  } catch (err) {
    // IDs, step and Graph status/code only: never names, paths or URLs.
    log.error('upload.session_failed', {
      requestId: req.id,
      step,
      reason: (err as Error).name,
      ...(err instanceof GraphError ? { statusCode: err.status, graphCode: err.code } : {}),
      mime: input.mime,
      captureMethod: input.captureMethod,
      folderDepth: segments.length,
    });
    return fail(502, 'storage_unavailable');
  }

  const { data: upload, error } = await db
    .from('uploads')
    .insert({
      request_id: req.id,
      client_id: req.client_id,
      final_filename: filename,
      target_folder_id: folderId,
      target_folder_path: [client.sharepoint_folder_path ?? '', ...segments]
        .filter(Boolean)
        .join('/'),
      declared_size_bytes: input.size,
      mime: input.mime,
      page_count: input.pageCount ?? null,
      capture_method: input.captureMethod,
      status: 'pending',
      uploaded_by: account.accessId,
    })
    .select('id')
    .single();
  if (error || !upload) {
    log.error('upload.insert_failed', { requestId: req.id, reason: error?.code ?? 'unknown' });
    return fail(500, 'server_error');
  }

  await audit({
    actorType: 'client',
    actorId: account.accessId,
    action: 'upload.started',
    targetType: 'upload',
    targetId: upload.id,
    metadata: {
      request_id: req.id,
      mime: input.mime,
      size_bytes: input.size,
      page_count: input.pageCount ?? null,
      capture: input.captureMethod,
    },
    meta: metaFromHeaders(request.headers),
  });

  // The upload URL goes to this browser only. It is never stored or logged.
  return NextResponse.json({
    uploadId: upload.id,
    uploadUrl,
    expiresAt,
    chunkSize: DEFAULT_CHUNK_SIZE,
  });
}
