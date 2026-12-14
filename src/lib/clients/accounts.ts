/**
 * Accounts: an individual client (a person or a married couple) or one of their businesses.
 * Each account has its own SharePoint folder, requests and uploads; a person may be given
 * access to several. Pure module, safe for client components and tests.
 */

import type { ClientKind, RequestStatus } from '@/lib/db/types';

export interface AccountLike {
  id: string;
  kind: ClientKind;
  first_name: string;
  last_name: string;
  business_name: string | null;
}

/** "River Bend Outfitters LLC" for a business, "Jane Smith" for an individual. */
export function accountName(a: Omit<AccountLike, 'id'>): string {
  if (a.kind === 'business' && a.business_name?.trim()) return a.business_name.trim();
  return `${a.first_name} ${a.last_name}`.trim();
}

/** A short line for lists: "Business" or "Individual". */
export function accountKindLabel(kind: ClientKind): string {
  return kind === 'business' ? 'Business' : 'Individual';
}

/** Individual accounts first, then businesses, each alphabetically. */
export function sortAccounts<T extends AccountLike>(accounts: readonly T[]): T[] {
  return [...accounts].sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'individual' ? -1 : 1) ||
      accountName(a).localeCompare(accountName(b), 'en', { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * The names a filename is built from. An individual's files start with their initial and
 * last name (JSmith_...); a business's files start with the business name
 * (RiverBendOutfittersLLC_...), since a business has its own folder and its own records.
 */
export function namingNames(a: Omit<AccountLike, 'id'>): { firstName: string; lastName: string } {
  if (a.kind === 'business' && a.business_name?.trim()) {
    return { firstName: '', lastName: a.business_name.trim() };
  }
  return { firstName: a.first_name, lastName: a.last_name };
}

/**
 * Which account to show first: the one asked for (if the person may see it), else the first
 * account with something still needed, else the first account.
 */
export function pickActiveAccount<T extends { id: string }>(
  accounts: readonly T[],
  requested: string | null | undefined,
  outstanding: Readonly<Record<string, number>> = {},
): T | null {
  if (!accounts.length) return null;
  const asked = requested ? accounts.find((a) => a.id === requested) : undefined;
  if (asked) return asked;
  return accounts.find((a) => (outstanding[a.id] ?? 0) > 0) ?? accounts[0]!;
}

/** A request the client still has to send (new, or sent back for a redo). */
export function isOutstanding(status: RequestStatus): boolean {
  return status === 'requested' || status === 'redo';
}

/** How many requests are still needed on each account. */
export function outstandingCounts(
  requests: readonly { client_id: string; status: RequestStatus }[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of requests) {
    if (isOutstanding(r.status)) counts[r.client_id] = (counts[r.client_id] ?? 0) + 1;
  }
  return counts;
}
