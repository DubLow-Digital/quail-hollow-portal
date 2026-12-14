import { FILE_ERROR_MESSAGES, type FileCheckError } from '@/lib/files/types';
import { ACTIVITY_EVENT } from '@/components/client/idle-logout';
import { UploadError, uploadInChunks } from './chunked-upload';

/**
 * Sends one prepared file for a request: the server checks the request and returns a
 * one-time upload link (/api/uploads/start), the browser sends the bytes straight to
 * SharePoint in chunks, then the server confirms the file arrived (/api/uploads/complete).
 * Used by the upload panel and by forms. Browser only.
 */

export type CaptureMethod = 'photo' | 'scan' | 'file' | 'form';

export interface SendFileInput {
  requestId: string;
  blob: Blob;
  mime: string;
  captureMethod: CaptureMethod;
  pageCount?: number;
  originalName?: string;
}

export type SendResult =
  | { ok: true }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; message: string; code?: string };

export const SERVER_ERRORS: Record<string, string> = {
  not_ready:
    'Your secure folder is still being set up. Please try again later, or call our office and we will help.',
  request_closed: 'This document is already complete. Thank you!',
  already_submitted: 'This form was already sent. Thank you!',
  rate_limited: 'Too many uploads in a short time. Please wait a few minutes and try again.',
  unauthorized: 'For your security you were signed out. Please sign in again to send this file.',
  verification_failed: 'Something went wrong while saving your file. Please try again.',
};

export const GENERIC_ERROR = 'We could not send your file. Check your connection and try again.';

export function messageFor(code: string | undefined): string {
  if (!code) return GENERIC_ERROR;
  if (code in FILE_ERROR_MESSAGES) return FILE_ERROR_MESSAGES[code as FileCheckError];
  return SERVER_ERRORS[code] ?? GENERIC_ERROR;
}

export async function postJson(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, data };
}

function refused(code: string | undefined): SendResult {
  return { ok: false, cancelled: false, message: messageFor(code), code };
}

export async function sendFile(
  input: SendFileInput,
  opts: { signal?: AbortSignal; onProgress?: (percent: number) => void } = {},
): Promise<SendResult> {
  // Keeps the sign-in alive during a long upload on a slow connection.
  const heartbeat = window.setInterval(
    () => {
      void fetch('/api/uploads/heartbeat', { method: 'POST' }).catch(() => undefined);
    },
    4 * 60 * 1000,
  );

  let uploadId: string | null = null;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const start = await postJson('/api/uploads/start', {
        requestId: input.requestId,
        mime: input.mime,
        size: input.blob.size,
        pageCount: input.pageCount,
        captureMethod: input.captureMethod,
        originalName: input.originalName,
      });
      if (!start.ok) return refused(start.data.error as string | undefined);
      uploadId = start.data.uploadId as string;

      let itemId: string | undefined;
      try {
        const item = await uploadInChunks(start.data.uploadUrl as string, input.blob, {
          signal: opts.signal,
          onProgress: (sent, total) => {
            opts.onProgress?.(Math.round((sent / total) * 100));
            window.dispatchEvent(new Event(ACTIVITY_EVENT));
          },
        });
        itemId = item.id;
      } catch (err) {
        if (err instanceof UploadError && err.code === 'maybe_complete') {
          itemId = undefined; // the server looks the file up by name
        } else if (err instanceof UploadError && err.code === 'session_expired' && attempt === 1) {
          await postJson('/api/uploads/fail', { uploadId, reason: 'session_expired' });
          uploadId = null;
          continue;
        } else {
          throw err;
        }
      }

      const done = await postJson('/api/uploads/complete', { uploadId, itemId });
      if (!done.ok) return refused(done.data.error as string | undefined);
      opts.onProgress?.(100);
      return { ok: true };
    }
    return refused(undefined);
  } catch (err) {
    const cancelled = err instanceof DOMException && err.name === 'AbortError';
    if (uploadId) {
      await postJson('/api/uploads/fail', {
        uploadId,
        reason: cancelled ? 'cancelled' : err instanceof UploadError ? 'rejected' : 'network',
      }).catch(() => undefined);
    }
    return cancelled ? { ok: false, cancelled: true } : refused(undefined);
  } finally {
    window.clearInterval(heartbeat);
  }
}
