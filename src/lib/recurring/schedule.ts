/**
 * Repeating document requests: the calendar math. Pure module, shared by the admin form (live
 * preview), the server actions and the daily job.
 *
 * A schedule asks for one document per period:
 *   weekly       7-day periods, the first one starting on the schedule's start date
 *   biweekly     14-day periods, likewise
 *   semimonthly  two periods a month, starting on day A and day B (1 and 16 gives the
 *                1st to the 15th and the 16th to the last day of the month)
 *   monthly      one period a month, starting on day A (1 gives the calendar month)
 *
 * Each period's request goes out on a send date counted from the period's first or last day
 * (for example the last day, or 2 days after it ends) and can be due a number of days after
 * it goes out. Dates are calendar dates (YYYY-MM-DD) in the firm's time zone; no times.
 */

export const FREQUENCIES = ['weekly', 'biweekly', 'semimonthly', 'monthly'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export type SendAnchor = 'start' | 'end';

export interface ScheduleRule {
  frequency: Frequency;
  /** Weekly and every 2 weeks: the first period starts here. Otherwise: start with the period that includes it. */
  startDate: string;
  /** Monthly: the day each period starts. Twice a month: the first period's start day. */
  dayA: number | null;
  /** Twice a month: the second period's start day. */
  dayB: number | null;
  sendAnchor: SendAnchor;
  /** Days after (positive) or before (negative) the period's first or last day. */
  sendOffsetDays: number;
  /** Days after the send date; null for no due date. */
  dueDays: number | null;
}

export interface Period {
  start: string;
  end: string;
}

export interface Occurrence extends Period {
  sendDate: string;
  dueDate: string | null;
}

export const LIMITS = {
  minDay: 1,
  /** Periods start on day 28 at the latest, so every month has the day. */
  maxDay: 28,
  minOffset: -14,
  maxOffset: 14,
  maxDueDays: 60,
  minYear: 2020,
  maxYear: 2100,
} as const;

/** How many missed periods one run of the daily job may still create for one schedule. */
export const MAX_CATCH_UP = 6;

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function toMs(iso: string): number {
  const m = ISO_DATE.exec(iso);
  if (!m || !isIsoDate(iso)) throw new RangeError(`Not a date: ${iso}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Calendar date for year, month (1-12, may overflow either way) and day. */
function dateOf(year: number, month: number, day: number): string {
  return fromMs(Date.UTC(year, month - 1, day));
}

export function addDays(iso: string, days: number): string {
  return fromMs(toMs(iso) + days * DAY_MS);
}

function parts(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return { y, m, d };
}

function daysBetween(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS);
}

/** Readable problems with a rule, or an empty list when it is usable. */
export function ruleProblems(rule: ScheduleRule): string[] {
  const problems: string[] = [];
  if (!FREQUENCIES.includes(rule.frequency)) problems.push('Choose how often.');
  if (!isIsoDate(rule.startDate)) problems.push('Enter a valid start date.');
  else {
    const { y } = parts(rule.startDate);
    if (y < LIMITS.minYear || y > LIMITS.maxYear) problems.push('Enter a valid start date.');
  }
  const okDay = (d: number | null) =>
    d !== null && Number.isInteger(d) && d >= LIMITS.minDay && d <= LIMITS.maxDay;
  if (rule.frequency === 'monthly' && !okDay(rule.dayA))
    problems.push(`Pick a start day from ${LIMITS.minDay} to ${LIMITS.maxDay}.`);
  if (rule.frequency === 'semimonthly') {
    if (!okDay(rule.dayA) || !okDay(rule.dayB))
      problems.push(`Pick two start days from ${LIMITS.minDay} to ${LIMITS.maxDay}.`);
    else if ((rule.dayB ?? 0) <= (rule.dayA ?? 0))
      problems.push('The second start day must come after the first.');
  }
  if (rule.sendAnchor !== 'start' && rule.sendAnchor !== 'end')
    problems.push('Choose when the request goes out.');
  if (
    !Number.isInteger(rule.sendOffsetDays) ||
    rule.sendOffsetDays < LIMITS.minOffset ||
    rule.sendOffsetDays > LIMITS.maxOffset
  )
    problems.push(`Send the request at most ${LIMITS.maxOffset} days before or after.`);
  if (
    rule.dueDays !== null &&
    (!Number.isInteger(rule.dueDays) || rule.dueDays < 0 || rule.dueDays > LIMITS.maxDueDays)
  )
    problems.push(`The due date must be 0 to ${LIMITS.maxDueDays} days after it is sent.`);
  return problems;
}

function assertUsable(rule: ScheduleRule): void {
  const problems = ruleProblems(rule);
  if (problems.length) throw new RangeError(problems.join(' '));
}

/** The period that includes the given date. */
export function periodContaining(rule: ScheduleRule, date: string): Period {
  assertUsable(rule);
  switch (rule.frequency) {
    case 'weekly':
    case 'biweekly': {
      const length = rule.frequency === 'weekly' ? 7 : 14;
      const k = Math.floor(daysBetween(rule.startDate, date) / length);
      const start = addDays(rule.startDate, k * length);
      return { start, end: addDays(start, length - 1) };
    }
    case 'monthly': {
      const day = rule.dayA!;
      const { y, m, d } = parts(date);
      const month = d >= day ? m : m - 1;
      const start = dateOf(y, month, day);
      return { start, end: addDays(dateOf(y, month + 1, day), -1) };
    }
    case 'semimonthly': {
      const a = rule.dayA!;
      const b = rule.dayB!;
      const { y, m, d } = parts(date);
      if (d >= b) return { start: dateOf(y, m, b), end: addDays(dateOf(y, m + 1, a), -1) };
      if (d >= a) return { start: dateOf(y, m, a), end: addDays(dateOf(y, m, b), -1) };
      return { start: dateOf(y, m - 1, b), end: addDays(dateOf(y, m, a), -1) };
    }
  }
}

export function nextPeriod(rule: ScheduleRule, period: Period): Period {
  return periodContaining(rule, addDays(period.end, 1));
}

export function sendDate(rule: ScheduleRule, period: Period): string {
  return addDays(rule.sendAnchor === 'start' ? period.start : period.end, rule.sendOffsetDays);
}

export function dueDate(rule: ScheduleRule, period: Period): string | null {
  return rule.dueDays === null ? null : addDays(sendDate(rule, period), rule.dueDays);
}

export function occurrence(rule: ScheduleRule, period: Period): Occurrence {
  return { ...period, sendDate: sendDate(rule, period), dueDate: dueDate(rule, period) };
}

/**
 * The first period to ask for: it starts no earlier than the period that includes the start
 * date, and its request goes out today or later (periods whose send date has passed are not
 * asked for). Used when a schedule is created, changed or resumed.
 */
export function firstPeriod(rule: ScheduleRule, today: string): Period {
  assertUsable(rule);
  if (!isIsoDate(today)) throw new RangeError(`Not a date: ${today}`);
  // A period is at most 31 days and a send date at most 14 days from its first or last day,
  // so nothing that starts before this date can still go out today or later.
  const earliestUseful = addDays(today, -50);
  const from = rule.startDate > earliestUseful ? rule.startDate : earliestUseful;
  let period = periodContaining(rule, from);
  for (let i = 0; i < 100 && sendDate(rule, period) < today; i++) period = nextPeriod(rule, period);
  return period;
}

/**
 * Where a schedule continues after it is created, changed or resumed: the first period from
 * `firstPeriod` that starts after the last period it already asked for, so a change never
 * asks again for days an earlier request covered.
 */
export function restartPeriod(rule: ScheduleRule, today: string, lastEnd: string | null): Period {
  let period = firstPeriod(rule, today);
  if (lastEnd && isIsoDate(lastEnd)) {
    for (let i = 0; i < 100 && period.start <= lastEnd; i++) period = nextPeriod(rule, period);
  }
  return period;
}

/** The next `count` requests, starting with the period that starts on `fromStart`. */
export function upcoming(rule: ScheduleRule, fromStart: string, count: number): Occurrence[] {
  const out: Occurrence[] = [];
  let period = periodContaining(rule, fromStart);
  for (let i = 0; i < count; i++) {
    out.push(occurrence(rule, period));
    period = nextPeriod(rule, period);
  }
  return out;
}

/**
 * What the daily job should create today: every period from `nextStart` whose send date is
 * today or earlier (at most `max`, oldest first), and where to continue next time.
 */
export function dueOccurrences(
  rule: ScheduleRule,
  nextStart: string,
  today: string,
  max = MAX_CATCH_UP,
): { due: Occurrence[]; nextStart: string } {
  const due: Occurrence[] = [];
  let period = periodContaining(rule, nextStart);
  while (due.length < max && sendDate(rule, period) <= today) {
    due.push(occurrence(rule, period));
    period = nextPeriod(rule, period);
  }
  return { due, nextStart: period.start };
}

// ---------------------------------------------------------------------------------------
// Wording (office and client facing). Never mentions how the portal works inside.
// ---------------------------------------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${{ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th'}`;
}

export function weekdayOf(iso: string): string {
  return WEEKDAYS[new Date(toMs(iso)).getUTCDay()]!;
}

function lastDayOfMonth(iso: string): number {
  const { y, m } = parts(iso);
  return parts(addDays(dateOf(y, m + 1, 1), -1)).d;
}

/** "Dec 1 – 15, 2026", "Nov 16 – Dec 15, 2026", "Dec 28, 2026 – Jan 3, 2027", "December 2026". */
export function periodLabel(start: string, end: string): string {
  const s = parts(start);
  const e = parts(end);
  if (s.y === e.y && s.m === e.m && s.d === 1 && e.d === lastDayOfMonth(end))
    return `${MONTHS_LONG[s.m - 1]} ${s.y}`;
  if (s.y !== e.y) return `${MONTHS[s.m - 1]} ${s.d}, ${s.y} – ${MONTHS[e.m - 1]} ${e.d}, ${e.y}`;
  if (s.m !== e.m) return `${MONTHS[s.m - 1]} ${s.d} – ${MONTHS[e.m - 1]} ${e.d}, ${s.y}`;
  if (s.d === e.d) return `${MONTHS[s.m - 1]} ${s.d}, ${s.y}`;
  return `${MONTHS[s.m - 1]} ${s.d} – ${e.d}, ${s.y}`;
}

/** "Fri, Dec 18, 2026" */
export function shortDate(iso: string): string {
  const { y, m, d } = parts(iso);
  return `${weekdayOf(iso).slice(0, 3)}, ${MONTHS[m - 1]} ${d}, ${y}`;
}

/** "Every 2 weeks, Monday to Sunday", "Twice a month: 1st – 15th and 16th – end of month". */
export function describeFrequency(rule: ScheduleRule): string {
  switch (rule.frequency) {
    case 'weekly':
    case 'biweekly': {
      const first = weekdayOf(rule.startDate);
      const last = weekdayOf(addDays(rule.startDate, 6));
      return `${rule.frequency === 'weekly' ? 'Every week' : 'Every 2 weeks'}, ${first} to ${last}`;
    }
    case 'monthly': {
      const a = rule.dayA!;
      return a === 1
        ? 'Every month (calendar month)'
        : `Every month: ${ordinal(a)} – ${ordinal(a - 1)}`;
    }
    case 'semimonthly': {
      const a = rule.dayA!;
      const b = rule.dayB!;
      const endOfSecond = a === 1 ? 'end of month' : ordinal(a - 1);
      return `Twice a month: ${ordinal(a)} – ${ordinal(b - 1)} and ${ordinal(b)} – ${endOfSecond}`;
    }
  }
}

function days(n: number): string {
  return `${n} day${n === 1 ? '' : 's'}`;
}

/** "on the last day of each period", "2 days after each period ends". */
export function describeSend(rule: Pick<ScheduleRule, 'sendAnchor' | 'sendOffsetDays'>): string {
  const n = rule.sendOffsetDays;
  if (rule.sendAnchor === 'end') {
    if (n === 0) return 'on the last day of each period';
    return n > 0 ? `${days(n)} after each period ends` : `${days(-n)} before each period ends`;
  }
  if (n === 0) return 'on the first day of each period';
  return n > 0 ? `${days(n)} after each period starts` : `${days(-n)} before each period starts`;
}

/** "due 3 days later", "due the same day", "no due date". */
export function describeDue(dueDaysValue: number | null): string {
  if (dueDaysValue === null) return 'no due date';
  if (dueDaysValue === 0) return 'due the same day';
  return `due ${days(dueDaysValue)} later`;
}

/** The send-timing choices the office picks from (anchor and offset). */
export const SEND_CHOICES: { value: string; anchor: SendAnchor; offset: number; label: string }[] =
  [
    { anchor: 'start' as const, offset: 0 },
    { anchor: 'end' as const, offset: -3 },
    { anchor: 'end' as const, offset: -2 },
    { anchor: 'end' as const, offset: -1 },
    { anchor: 'end' as const, offset: 0 },
    { anchor: 'end' as const, offset: 1 },
    { anchor: 'end' as const, offset: 2 },
    { anchor: 'end' as const, offset: 3 },
    { anchor: 'end' as const, offset: 5 },
    { anchor: 'end' as const, offset: 7 },
  ].map((c) => {
    const text = describeSend({ sendAnchor: c.anchor, sendOffsetDays: c.offset }).replace(
      /^on the /,
      'the ',
    );
    return {
      ...c,
      value: `${c.anchor}:${c.offset}`,
      label: text[0]!.toUpperCase() + text.slice(1),
    };
  });

/**
 * A period written short for file names, so paths stay within Windows' limit:
 * "2026-12" (a whole calendar month), "2026-12-01to15" (within a month),
 * "2026-11-16to12-15" (across months), "2026-12-28to2027-01-03" (across years), or
 * "2026-12-07" for a single day. Each starts with the first date, so files sort in order.
 */
export function periodFilenamePart(start: string, end: string): string {
  if (start === end) return start;
  const s = parts(start);
  const e = parts(end);
  if (s.y === e.y && s.m === e.m) {
    if (s.d === 1 && e.d === lastDayOfMonth(end)) return start.slice(0, 7);
    return `${start}to${end.slice(8)}`;
  }
  if (s.y === e.y) return `${start}to${end.slice(5)}`;
  return `${start}to${end}`;
}

/** Due-date choices: days after the request goes out (null for none). */
export const DUE_CHOICES: { value: string; days: number | null; label: string }[] = [
  null,
  0,
  1,
  2,
  3,
  5,
  7,
  10,
  14,
  21,
  30,
].map((n) => ({
  value: n === null ? '' : String(n),
  days: n,
  label:
    n === null
      ? 'No due date'
      : n === 0
        ? 'The day it goes out'
        : `${n} day${n === 1 ? '' : 's'} after it goes out`,
}));

/** Highest number for repeating requests of one document on one account. */
export const MAX_SERIES = 99;

/**
 * The number a new repeating request takes when its account already has some for the same
 * document: the lowest one free (1, 2, ...), or null when all are taken.
 */
export function lowestFreeNumber(taken: readonly number[]): number | null {
  const used = new Set(taken);
  for (let n = 1; n <= MAX_SERIES; n++) if (!used.has(n)) return n;
  return null;
}
