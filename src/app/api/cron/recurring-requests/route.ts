import { NextResponse, type NextRequest } from 'next/server';
import { cronSecret } from '@/lib/env';
import { log } from '@/lib/log';
import { cronAuthorized } from '@/lib/recurring/cron-auth';
import { runRecurringRequests } from '@/lib/recurring/run';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Daily job (Vercel Cron, see vercel.json) that creates repeating document requests. Only
 * Vercel Cron can call it: it must send `Authorization: Bearer <CRON_SECRET>`. The response
 * and the log hold counts only.
 */
export async function GET(request: NextRequest) {
  const secret = cronSecret();
  if (!secret) {
    log.warn('recurring.not_configured', { route: 'cron' });
    return NextResponse.json({ error: 'not_configured' }, { status: 503, headers: NO_STORE });
  }
  if (!cronAuthorized(request.headers.get('authorization'), secret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  }
  const started = Date.now();
  try {
    const summary = await runRecurringRequests();
    log.info('recurring.run', {
      route: 'cron',
      status: summary.failed ? 'partial' : 'ok',
      durationMs: Date.now() - started,
      ...summary,
    });
    return NextResponse.json(summary, { headers: NO_STORE });
  } catch {
    log.error('recurring.run_failed', { route: 'cron', durationMs: Date.now() - started });
    return NextResponse.json({ error: 'failed' }, { status: 500, headers: NO_STORE });
  }
}
