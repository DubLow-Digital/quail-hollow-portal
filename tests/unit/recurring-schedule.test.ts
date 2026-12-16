import { describe, expect, it } from 'vitest';
import {
  DUE_CHOICES,
  SEND_CHOICES,
  addDays,
  describeDue,
  describeFrequency,
  describeSend,
  dueDate,
  dueOccurrences,
  firstPeriod,
  isIsoDate,
  nextPeriod,
  ordinal,
  periodContaining,
  periodFilenamePart,
  lowestFreeNumber,
  MAX_SERIES,
  periodLabel,
  restartPeriod,
  ruleProblems,
  sendDate,
  shortDate,
  upcoming,
  type ScheduleRule,
} from '@/lib/recurring/schedule';

const base: ScheduleRule = {
  frequency: 'weekly',
  startDate: '2026-12-07', // a Monday
  dayA: null,
  dayB: null,
  sendAnchor: 'end',
  sendOffsetDays: 0,
  dueDays: 3,
};
const weekly = base;
const biweekly: ScheduleRule = { ...base, frequency: 'biweekly' };
const semi: ScheduleRule = { ...base, frequency: 'semimonthly', dayA: 1, dayB: 16 };
const monthly: ScheduleRule = { ...base, frequency: 'monthly', dayA: 1 };

describe('dates', () => {
  it('checks calendar dates', () => {
    expect(isIsoDate('2028-02-29')).toBe(true);
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('12/01/2026')).toBe(false);
  });
  it('adds days across months, years and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    // No daylight saving surprises: dates only.
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02');
  });
});

describe('weekly and every 2 weeks', () => {
  it('starts periods on the start date and repeats every 7 days', () => {
    expect(periodContaining(weekly, '2026-12-07')).toEqual({
      start: '2026-12-07',
      end: '2026-12-13',
    });
    expect(periodContaining(weekly, '2026-12-13')).toEqual({
      start: '2026-12-07',
      end: '2026-12-13',
    });
    expect(periodContaining(weekly, '2026-12-14')).toEqual({
      start: '2026-12-14',
      end: '2026-12-20',
    });
    expect(periodContaining(weekly, '2026-12-31')).toEqual({
      start: '2026-12-28',
      end: '2027-01-03',
    });
  });
  it('works for dates before the start date too', () => {
    expect(periodContaining(weekly, '2026-12-06')).toEqual({
      start: '2026-11-30',
      end: '2026-12-06',
    });
  });
  it('keeps every-2-weeks periods in step with the start date', () => {
    expect(periodContaining(biweekly, '2026-12-20')).toEqual({
      start: '2026-12-07',
      end: '2026-12-20',
    });
    expect(periodContaining(biweekly, '2026-12-21')).toEqual({
      start: '2026-12-21',
      end: '2027-01-03',
    });
    expect(upcoming(biweekly, '2026-12-07', 3).map((o) => o.start)).toEqual([
      '2026-12-07',
      '2026-12-21',
      '2027-01-04',
    ]);
  });
});

describe('twice a month', () => {
  it('splits 1st – 15th and 16th – last day', () => {
    expect(periodContaining(semi, '2026-12-01')).toEqual({
      start: '2026-12-01',
      end: '2026-12-15',
    });
    expect(periodContaining(semi, '2026-12-15')).toEqual({
      start: '2026-12-01',
      end: '2026-12-15',
    });
    expect(periodContaining(semi, '2026-12-16')).toEqual({
      start: '2026-12-16',
      end: '2026-12-31',
    });
    expect(periodContaining(semi, '2027-02-20')).toEqual({
      start: '2027-02-16',
      end: '2027-02-28',
    });
    expect(periodContaining(semi, '2028-02-20')).toEqual({
      start: '2028-02-16',
      end: '2028-02-29',
    });
    expect(periodContaining(semi, '2026-04-30')).toEqual({
      start: '2026-04-16',
      end: '2026-04-30',
    });
  });
  it('supports two other start days, wrapping across months and years', () => {
    const rule: ScheduleRule = { ...semi, dayA: 5, dayB: 20 };
    expect(periodContaining(rule, '2026-12-10')).toEqual({
      start: '2026-12-05',
      end: '2026-12-19',
    });
    expect(periodContaining(rule, '2026-12-25')).toEqual({
      start: '2026-12-20',
      end: '2027-01-04',
    });
    expect(periodContaining(rule, '2027-01-02')).toEqual({
      start: '2026-12-20',
      end: '2027-01-04',
    });
    expect(nextPeriod(rule, { start: '2026-12-20', end: '2027-01-04' })).toEqual({
      start: '2027-01-05',
      end: '2027-01-19',
    });
  });
  it('alternates periods without gaps or overlaps for a whole year', () => {
    let p = periodContaining(semi, '2026-01-01');
    for (let i = 0; i < 24; i++) {
      const next = nextPeriod(semi, p);
      expect(next.start).toBe(addDays(p.end, 1));
      p = next;
    }
    expect(p.start).toBe('2027-01-01');
  });
});

describe('monthly', () => {
  it('uses the calendar month for day 1', () => {
    expect(periodContaining(monthly, '2026-02-14')).toEqual({
      start: '2026-02-01',
      end: '2026-02-28',
    });
    expect(periodContaining(monthly, '2026-12-31')).toEqual({
      start: '2026-12-01',
      end: '2026-12-31',
    });
  });
  it('runs from the start day to the day before it next month', () => {
    const rule: ScheduleRule = { ...monthly, dayA: 10 };
    expect(periodContaining(rule, '2026-12-10')).toEqual({
      start: '2026-12-10',
      end: '2027-01-09',
    });
    expect(periodContaining(rule, '2026-12-09')).toEqual({
      start: '2026-11-10',
      end: '2026-12-09',
    });
    expect(periodContaining(rule, '2026-01-05')).toEqual({
      start: '2025-12-10',
      end: '2026-01-09',
    });
  });
});

describe('send and due dates', () => {
  const period = { start: '2026-12-01', end: '2026-12-15' };
  it('counts from the last day of the period', () => {
    expect(sendDate(semi, period)).toBe('2026-12-15');
    expect(sendDate({ ...semi, sendOffsetDays: 2 }, period)).toBe('2026-12-17');
    expect(sendDate({ ...semi, sendOffsetDays: -3 }, period)).toBe('2026-12-12');
  });
  it('counts from the first day of the period', () => {
    expect(sendDate({ ...semi, sendAnchor: 'start' }, period)).toBe('2026-12-01');
  });
  it('makes the due date a number of days after it goes out, or none', () => {
    expect(dueDate(semi, period)).toBe('2026-12-18');
    expect(dueDate({ ...semi, dueDays: 0 }, period)).toBe('2026-12-15');
    expect(dueDate({ ...semi, dueDays: null }, period)).toBeNull();
  });
});

describe('firstPeriod', () => {
  it('starts with the period that includes the start date when it still goes out later', () => {
    expect(firstPeriod(semi, '2026-12-10')).toEqual({ start: '2026-12-01', end: '2026-12-15' });
  });
  it('asks for a period that goes out today', () => {
    expect(firstPeriod(semi, '2026-12-15')).toEqual({ start: '2026-12-01', end: '2026-12-15' });
  });
  it('skips periods whose send date has passed', () => {
    expect(firstPeriod(semi, '2026-12-16')).toEqual({ start: '2026-12-16', end: '2026-12-31' });
    const late: ScheduleRule = { ...semi, sendOffsetDays: 3 };
    expect(firstPeriod(late, '2026-12-17')).toEqual({ start: '2026-12-01', end: '2026-12-15' });
    expect(firstPeriod(late, '2026-12-19')).toEqual({ start: '2026-12-16', end: '2026-12-31' });
  });
  it('waits for a start date in the future', () => {
    expect(firstPeriod({ ...weekly, startDate: '2027-01-04' }, '2026-12-16')).toEqual({
      start: '2027-01-04',
      end: '2027-01-10',
    });
    expect(firstPeriod({ ...monthly, startDate: '2027-03-15' }, '2026-12-16')).toEqual({
      start: '2027-03-01',
      end: '2027-03-31',
    });
  });
  it('handles a start date long ago without walking every period since', () => {
    const old: ScheduleRule = { ...biweekly, startDate: '2020-01-06' };
    const p = firstPeriod(old, '2026-12-16');
    expect(sendDate(old, p) >= '2026-12-16').toBe(true);
    expect(
      sendDate(old, { start: addDays(p.start, -14), end: addDays(p.end, -14) }) < '2026-12-16',
    ).toBe(true);
    // Still in step with the original start date.
    expect((Date.parse(p.start) - Date.parse('2020-01-06')) % (14 * 86_400_000)).toBe(0);
  });
});

describe('dueOccurrences (the daily job)', () => {
  it('creates nothing before the send date', () => {
    expect(dueOccurrences(semi, '2026-12-01', '2026-12-14')).toEqual({
      due: [],
      nextStart: '2026-12-01',
    });
  });
  it('creates the period on its send date and moves on', () => {
    const r = dueOccurrences(semi, '2026-12-01', '2026-12-15');
    expect(r.due).toEqual([
      { start: '2026-12-01', end: '2026-12-15', sendDate: '2026-12-15', dueDate: '2026-12-18' },
    ]);
    expect(r.nextStart).toBe('2026-12-16');
  });
  it('catches up on missed days, oldest first, up to the limit', () => {
    const r = dueOccurrences(weekly, '2026-12-07', '2027-01-20');
    expect(r.due.map((o) => o.start)).toEqual([
      '2026-12-07',
      '2026-12-14',
      '2026-12-21',
      '2026-12-28',
      '2027-01-04',
      '2027-01-11',
    ]);
    expect(r.nextStart).toBe('2027-01-18');
    const rest = dueOccurrences(weekly, r.nextStart, '2027-01-25');
    expect(rest.due.map((o) => o.start)).toEqual(['2027-01-18']);
  });
});

describe('wording', () => {
  it('labels periods for people', () => {
    expect(periodLabel('2026-12-01', '2026-12-15')).toBe('Dec 1 – 15, 2026');
    expect(periodLabel('2026-12-01', '2026-12-31')).toBe('December 2026');
    expect(periodLabel('2026-11-16', '2026-12-15')).toBe('Nov 16 – Dec 15, 2026');
    expect(periodLabel('2026-12-28', '2027-01-03')).toBe('Dec 28, 2026 – Jan 3, 2027');
    expect(shortDate('2026-12-18')).toBe('Fri, Dec 18, 2026');
  });
  it('describes the schedule', () => {
    expect(describeFrequency(weekly)).toBe('Every week, Monday to Sunday');
    expect(describeFrequency(biweekly)).toBe('Every 2 weeks, Monday to Sunday');
    expect(describeFrequency(semi)).toBe('Twice a month: 1st – 15th and 16th – end of month');
    expect(describeFrequency({ ...semi, dayA: 5, dayB: 20 })).toBe(
      'Twice a month: 5th – 19th and 20th – 4th',
    );
    expect(describeFrequency(monthly)).toBe('Every month (calendar month)');
    expect(describeFrequency({ ...monthly, dayA: 22 })).toBe('Every month: 22nd – 21st');
    expect(describeSend(semi)).toBe('on the last day of each period');
    expect(describeSend({ sendAnchor: 'end', sendOffsetDays: 1 })).toBe(
      '1 day after each period ends',
    );
    expect(describeSend({ sendAnchor: 'end', sendOffsetDays: -2 })).toBe(
      '2 days before each period ends',
    );
    expect(describeSend({ sendAnchor: 'start', sendOffsetDays: 0 })).toBe(
      'on the first day of each period',
    );
    expect(describeDue(null)).toBe('no due date');
    expect(describeDue(0)).toBe('due the same day');
    expect(describeDue(3)).toBe('due 3 days later');
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(ordinal)).toEqual([
      '1st',
      '2nd',
      '3rd',
      '4th',
      '11th',
      '12th',
      '13th',
      '21st',
      '22nd',
      '23rd',
    ]);
  });
  it('offers send choices with readable labels and unique values', () => {
    expect(new Set(SEND_CHOICES.map((c) => c.value)).size).toBe(SEND_CHOICES.length);
    expect(SEND_CHOICES.find((c) => c.value === 'end:0')?.label).toBe(
      'The last day of each period',
    );
    expect(SEND_CHOICES.find((c) => c.value === 'end:2')?.label).toBe(
      '2 days after each period ends',
    );
  });
  it('builds the filename part for a period', () => {
    expect(periodFilenamePart('2026-12-01', '2026-12-15')).toBe('2026-12-01to15');
    expect(periodFilenamePart('2026-12-16', '2026-12-31')).toBe('2026-12-16to31');
    expect(periodFilenamePart('2026-12-01', '2026-12-31')).toBe('2026-12');
    expect(periodFilenamePart('2026-02-01', '2026-02-28')).toBe('2026-02');
    expect(periodFilenamePart('2026-11-16', '2026-12-15')).toBe('2026-11-16to12-15');
    expect(periodFilenamePart('2026-12-28', '2027-01-03')).toBe('2026-12-28to2027-01-03');
    expect(periodFilenamePart('2026-12-07', '2026-12-07')).toBe('2026-12-07');
  });
});

describe('ruleProblems', () => {
  it('accepts good rules', () => {
    for (const rule of [weekly, biweekly, semi, monthly]) expect(ruleProblems(rule)).toEqual([]);
  });
  it('refuses days outside 1 to 28 and out-of-order days', () => {
    expect(ruleProblems({ ...monthly, dayA: 31 })).not.toEqual([]);
    expect(ruleProblems({ ...monthly, dayA: null })).not.toEqual([]);
    expect(ruleProblems({ ...semi, dayA: 16, dayB: 1 })).toEqual([
      'The second start day must come after the first.',
    ]);
    expect(ruleProblems({ ...semi, dayB: 29 })).not.toEqual([]);
  });
  it('refuses bad dates, offsets and due days', () => {
    expect(ruleProblems({ ...weekly, startDate: '2026-02-30' })).not.toEqual([]);
    expect(ruleProblems({ ...weekly, startDate: '1999-01-01' })).not.toEqual([]);
    expect(ruleProblems({ ...weekly, sendOffsetDays: 15 })).not.toEqual([]);
    expect(ruleProblems({ ...weekly, sendOffsetDays: 1.5 })).not.toEqual([]);
    expect(ruleProblems({ ...weekly, dueDays: 61 })).not.toEqual([]);
    expect(ruleProblems({ ...weekly, dueDays: -1 })).not.toEqual([]);
  });
  it('throws instead of computing with a bad rule', () => {
    expect(() => periodContaining({ ...monthly, dayA: 0 }, '2026-12-01')).toThrow(RangeError);
  });
});

describe('restartPeriod (after a change or resume)', () => {
  const twice: ScheduleRule = {
    ...base,
    frequency: 'semimonthly',
    startDate: '2026-12-01',
    dayA: 1,
    dayB: 16,
  };

  it('is the first period whose request has not gone out yet', () => {
    expect(restartPeriod(twice, '2026-12-10', null)).toEqual({
      start: '2026-12-01',
      end: '2026-12-15',
    });
    expect(restartPeriod(twice, '2026-12-16', null)).toEqual({
      start: '2026-12-16',
      end: '2026-12-31',
    });
  });

  it('never asks again for days an earlier request covered', () => {
    // Dec 1-15 already went out; switching to monthly continues after it.
    const monthly: ScheduleRule = { ...twice, frequency: 'monthly', dayB: null };
    const next = restartPeriod(monthly, '2026-12-10', '2026-12-15');
    expect(next).toEqual({ start: '2027-01-01', end: '2027-01-31' });
    expect(restartPeriod(twice, '2026-12-10', '2026-12-15')).toEqual({
      start: '2026-12-16',
      end: '2026-12-31',
    });
  });
});

describe('DUE_CHOICES', () => {
  it('offers no due date first and words each choice', () => {
    expect(DUE_CHOICES[0]).toEqual({ value: '', days: null, label: 'No due date' });
    expect(DUE_CHOICES.find((c) => c.days === 0)?.label).toBe('The day it goes out');
    expect(DUE_CHOICES.find((c) => c.days === 3)?.label).toBe('3 days after it goes out');
  });
});

describe('lowestFreeNumber', () => {
  it('gives the lowest number not taken by the same document on the account', () => {
    expect(lowestFreeNumber([])).toBe(1);
    expect(lowestFreeNumber([1])).toBe(2);
    expect(lowestFreeNumber([2])).toBe(1);
    expect(lowestFreeNumber([1, 2, 4])).toBe(3);
    expect(lowestFreeNumber(Array.from({ length: MAX_SERIES }, (_, i) => i + 1))).toBeNull();
  });
});
