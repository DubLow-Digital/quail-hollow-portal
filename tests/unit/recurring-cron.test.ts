import { describe, expect, it } from 'vitest';
import { cronSecret } from '@/lib/env';
import { cronAuthorized } from '@/lib/recurring/cron-auth';

const SECRET = 'a'.repeat(32);

describe('daily job authorization', () => {
  it('accepts only the exact Bearer secret', () => {
    expect(cronAuthorized(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(cronAuthorized(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(cronAuthorized(SECRET, SECRET)).toBe(false);
    expect(cronAuthorized(`bearer ${SECRET}`, SECRET)).toBe(false);
    expect(cronAuthorized('', SECRET)).toBe(false);
    expect(cronAuthorized(null, SECRET)).toBe(false);
  });

  it('refuses everything when no secret is set', () => {
    expect(cronAuthorized('Bearer ', null)).toBe(false);
    expect(cronAuthorized(`Bearer ${SECRET}`, null)).toBe(false);
  });

  it('treats a missing or short CRON_SECRET as not set', () => {
    expect(cronSecret({})).toBeNull();
    expect(cronSecret({ CRON_SECRET: '   ' })).toBeNull();
    expect(cronSecret({ CRON_SECRET: 'short' })).toBeNull();
    expect(cronSecret({ CRON_SECRET: ` ${SECRET} ` })).toBe(SECRET);
  });
});
