import { periodLabel } from '@/lib/recurring/schedule';

/**
 * The name shown for a document type. When the type asks for both sides of a card,
 * "(front and back)" is added, unless the name already says so. When it does not, front and
 * back are never mentioned.
 */
export function documentLabel(
  type: { name: string; requires_front_back?: boolean | null } | null | undefined,
  fallback = 'Document',
): string {
  if (!type) return fallback;
  if (!type.requires_front_back || /front\s+and\s+back/i.test(type.name)) return type.name;
  return `${type.name} (front and back)`;
}

/**
 * The document type with its number, when an account repeats the same document more than
 * once ("Payroll Form 2"). Unchanged otherwise.
 */
export function withNumber<T extends { name: string }>(
  type: T | null | undefined,
  series: number | null | undefined,
): T | null | undefined {
  return type && series ? { ...type, name: `${type.name} ${series}` } : type;
}

/**
 * A request's title: the document (and its number, when the account has several repeating
 * ones), then the period a repeating request is for ("Payroll Form 2, Dec 1 – 15, 2026") or
 * else its tax year ("W-2 (2025)").
 */
export function requestTitle(
  type: { name: string; requires_front_back?: boolean | null } | null | undefined,
  req: {
    tax_year?: number | null;
    period_start?: string | null;
    period_end?: string | null;
    series?: number | null;
  },
  fallback = 'Document',
): string {
  const label = documentLabel(withNumber(type, req.series), fallback);
  if (req.period_start && req.period_end)
    return `${label}, ${periodLabel(req.period_start, req.period_end)}`;
  return req.tax_year ? `${label} (${req.tax_year})` : label;
}
