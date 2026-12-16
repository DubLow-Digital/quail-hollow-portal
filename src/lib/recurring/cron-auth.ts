import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Checks the `Authorization: Bearer <secret>` header Vercel Cron sends. Both sides are hashed
 * first so the comparison takes the same time whatever the header's length.
 */
export function cronAuthorized(header: string | null, secret: string | null): boolean {
  if (!secret || !header) return false;
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}
