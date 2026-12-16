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
 * A request's title: the document, then the period a repeating request is for
 * ("Payroll Form, Dec 1 – 15, 2026") or else its tax year ("W-2 (2025)").
 */
export function requestTitle(
  type: { name: string; requires_front_back?: boolean | null } | null | undefined,
  req: { tax_year?: number | null; period_start?: string | null; period_end?: string | null },
  fallback = 'Document',
): string {
  const label = documentLabel(type, fallback);
  if (req.period_start && req.period_end)
    return `${label}, ${periodLabel(req.period_start, req.period_end)}`;
  return req.tax_year ? `${label} (${req.tax_year})` : label;
}
