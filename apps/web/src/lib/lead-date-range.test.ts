// @vitest-environment node
// lib/lead-date-range.ts - the Lead Inbox created-date filter's conversions.
//
// The load-bearing assertions are the BOUNDARIES: `createdTo` must be the next
// midnight (half-open window), never the picked day's own midnight, or the
// last day of the range silently loses its rows. And the URL round-trip must
// stay a LOCAL day, because a UTC instant shifts the day by 5h30m in IST.
import { describe, expect, it } from 'vitest';

import {
  createdWindowForRange,
  dateRangeCalendarBounds,
  leadDatePresets,
  rangeFromParams,
  rangeToParams,
  toDateParam,
} from './lead-date-range';

const day = (year: number, month: number, date: number) => new Date(year, month - 1, date);

describe('createdWindowForRange', () => {
  it('returns null for no range and for a range with no `from`', () => {
    expect(createdWindowForRange(undefined)).toBeNull();
    expect(createdWindowForRange({ from: undefined })).toBeNull();
  });

  it('starts at local midnight of the first day', () => {
    const window = createdWindowForRange({ from: day(2026, 12, 1), to: day(2026, 12, 1) });
    expect(window).not.toBeNull();
    const from = new Date(window!.createdFrom);
    expect(from.getFullYear()).toBe(2026);
    expect(from.getMonth()).toBe(11);
    expect(from.getDate()).toBe(1);
    expect(from.getHours()).toBe(0);
    expect(from.getMinutes()).toBe(0);
  });

  it('ends at the NEXT local midnight (end-exclusive, whole last day included)', () => {
    const window = createdWindowForRange({ from: day(2026, 12, 1), to: day(2026, 12, 7) });
    const to = new Date(window!.createdTo);
    expect(to.getDate()).toBe(8);
    expect(to.getHours()).toBe(0);
    expect(to.getTime() - new Date(window!.createdFrom).getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('keeps a lead created at 23:59:59.999 on the last picked day inside the range', () => {
    const window = createdWindowForRange({ from: day(2026, 12, 1), to: day(2026, 12, 7) });
    const createdFrom = new Date(window!.createdFrom).getTime();
    const createdTo = new Date(window!.createdTo).getTime();

    // The API filters `createdAt >= createdFrom AND createdAt < createdTo`, so
    // "to = end of day" is expressed as "to = the NEXT midnight". Pinning the
    // final millisecond here is the difference between reading the code as
    // end-exclusive and it actually dropping a lead added late in the evening.
    expect(new Date(2026, 11, 7, 23, 59, 59, 999).getTime()).toBeLessThan(createdTo);
    expect(new Date(2026, 11, 8, 0, 0, 0, 0).getTime()).toBe(createdTo);
    expect(createdFrom).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).getTime());
  });

  it('treats a half-finished range as that single day', () => {
    const window = createdWindowForRange({ from: day(2026, 12, 3) });
    const to = new Date(window!.createdTo);
    expect(to.getDate()).toBe(4);
  });

  it('normalises a time-of-day `from` (presets use addDays, keeping the clock)', () => {
    const midAfternoon = new Date(2026, 11, 1, 15, 45, 30);
    const window = createdWindowForRange({ from: midAfternoon, to: midAfternoon });
    const from = new Date(window!.createdFrom);
    expect(from.getHours()).toBe(0);
    expect(from.getMinutes()).toBe(0);
    expect(from.getSeconds()).toBe(0);
  });
});

describe('toDateParam', () => {
  it('prints the LOCAL calendar day, zero-padded', () => {
    expect(toDateParam(day(2026, 1, 5))).toBe('2026-01-05');
    expect(toDateParam(day(2026, 12, 31))).toBe('2026-12-31');
  });

  it('does not shift the day for a late-evening local time', () => {
    // 23:30 IST is 18:00 UTC the same day; a UTC-based formatter would keep the
    // same date here but break for 00:30 IST, which is the next-day case below.
    expect(toDateParam(new Date(2026, 11, 1, 23, 30))).toBe('2026-12-01');
    expect(toDateParam(new Date(2026, 11, 1, 0, 30))).toBe('2026-12-01');
  });
});

describe('rangeToParams / rangeFromParams', () => {
  it('round-trips a range through the URL form', () => {
    const range = { from: day(2026, 12, 1), to: day(2026, 12, 7) };
    const params = rangeToParams(range);
    expect(params).toEqual({ from: '2026-12-01', to: '2026-12-07' });
    const back = rangeFromParams(params!.from, params!.to);
    expect(back?.from?.getTime()).toBe(range.from.getTime());
    expect(back?.to?.getTime()).toBe(range.to.getTime());
  });

  it('returns null params when nothing is picked', () => {
    expect(rangeToParams(undefined)).toBeNull();
    expect(rangeToParams({ from: undefined })).toBeNull();
  });

  it('a single-day range still writes both ends', () => {
    expect(rangeToParams({ from: day(2026, 12, 1) })).toEqual({
      from: '2026-12-01',
      to: '2026-12-01',
    });
  });

  it('missing params mean "no filter"', () => {
    expect(rangeFromParams(null, null)).toBeUndefined();
    expect(rangeFromParams(null, '2026-12-07')).toBeUndefined();
  });

  it('a missing `to` falls back to the `from` day', () => {
    const range = rangeFromParams('2026-12-05', null);
    expect(range?.from?.getDate()).toBe(5);
    expect(range?.to?.getTime()).toBe(range?.from?.getTime());
  });

  it('malformed params are ignored rather than thrown on', () => {
    expect(rangeFromParams('not-a-date', '2026-12-07')).toBeUndefined();
    expect(rangeFromParams('2026-13-01', '2026-12-07')).toBeUndefined();
    // 31 February rolls over to March; the round-trip check rejects it.
    expect(rangeFromParams('2026-02-31', null)).toBeUndefined();
    expect(rangeFromParams('2026-12-1', null)).toBeUndefined();
  });
});

describe('leadDatePresets', () => {
  // A fixed Wednesday in December, so the calendar-relative picks are pinned to
  // something with both a previous month and a year boundary behind it.
  const TODAY = new Date(2026, 11, 16);
  const presets = leadDatePresets(TODAY);
  const preset = (label: string) => {
    const found = presets.find((p) => p.label === label);
    if (found === undefined) throw new Error(`missing preset: ${label}`);
    // The library resolves a preset as addDays(today, n) at click time, so undoing
    // the offset here is the same journey the picker takes.
    const at = (offset: number) => {
      const d = new Date(TODAY.getTime());
      d.setDate(d.getDate() + offset);
      return d;
    };
    return { from: at(found.from), to: at(found.to), raw: found };
  };

  it('offers the day-count picks the user asked for', () => {
    expect(presets.map((p) => p.label)).toEqual([
      'Today',
      'Yesterday',
      'Last 7 days',
      'Last 14 days',
      'Last 30 days',
      'This week',
      'Last week',
      'This month',
      'Last month',
    ]);
  });

  it('Last 7 days is seven days INCLUDING today', () => {
    const { raw, from, to } = preset('Last 7 days');
    expect(raw).toEqual({ label: 'Last 7 days', from: -6, to: 0 });
    expect((to.getTime() - from.getTime()) / 86_400_000).toBe(6);
  });

  it('Today and Yesterday are single days', () => {
    expect(preset('Today').from.getDate()).toBe(16);
    expect(preset('Today').to.getDate()).toBe(16);
    expect(preset('Yesterday').from.getDate()).toBe(15);
    expect(preset('Yesterday').to.getDate()).toBe(15);
  });

  it('This month runs from the 1st to today', () => {
    const { from, to } = preset('This month');
    expect([from.getFullYear(), from.getMonth(), from.getDate()]).toEqual([2026, 11, 1]);
    expect([to.getMonth(), to.getDate()]).toEqual([11, 16]);
  });

  it('Last month is the whole previous month, not 30 days back from today', () => {
    const { from, to } = preset('Last month');
    expect([from.getMonth(), from.getDate()]).toEqual([10, 1]);
    expect([to.getMonth(), to.getDate()]).toEqual([10, 30]);
  });

  it('Last 14 days spans a fortnight ending today', () => {
    const { raw, from, to } = preset('Last 14 days');
    expect(raw).toEqual({ label: 'Last 14 days', from: -13, to: 0 });
    expect((to.getTime() - from.getTime()) / 86_400_000).toBe(13);
  });

  it('This week starts on the Sunday the calendar grid starts on', () => {
    // 16 Dec 2026 is a Wednesday, so Sunday is the 13th.
    const { from, to } = preset('This week');
    expect([from.getMonth(), from.getDate(), from.getDay()]).toEqual([11, 13, 0]);
    expect([to.getDate(), to.getDay()]).toEqual([16, 3]);
  });

  it('Last week is the whole previous Sunday-to-Saturday', () => {
    const { from, to } = preset('Last week');
    expect([from.getMonth(), from.getDate(), from.getDay()]).toEqual([11, 6, 0]);
    expect([to.getMonth(), to.getDate(), to.getDay()]).toEqual([11, 12, 6]);
  });

  it('every preset ends today or earlier, and none runs backwards', () => {
    for (const p of presets) {
      expect(p.to).toBeLessThanOrEqual(0);
      expect(p.from).toBeLessThanOrEqual(p.to);
    }
  });

  it('handles a January 1st "today" without crossing into the wrong month', () => {
    // 1 Jan 2027 is a Friday: the week began Sunday 27 Dec, the Saturday before
    // that was 26 Dec.
    const newYear = leadDatePresets(new Date(2027, 0, 1));
    const lastMonth = newYear.find((p) => p.label === 'Last month');
    // 1 Jan 2027 backwards to 1 Dec 2026 is 31 days; 31 Dec 2026 is 1 day back.
    expect(lastMonth).toEqual({ label: 'Last month', from: -31, to: -1 });
    expect(newYear.find((p) => p.label === 'This week')).toEqual({
      label: 'This week',
      from: -5,
      to: 0,
    });
    expect(newYear.find((p) => p.label === 'Last week')).toEqual({
      label: 'Last week',
      from: -12,
      to: -6,
    });
  });
});

describe('dateRangeCalendarBounds', () => {
  it('spans three years back to the end of the current month', () => {
    const bounds = dateRangeCalendarBounds(new Date(2026, 11, 16));
    expect(bounds.startMonth.getFullYear()).toBe(2023);
    expect(bounds.startMonth.getMonth()).toBe(0);
    expect(bounds.startMonth.getDate()).toBe(1);
    expect(bounds.endMonth.getFullYear()).toBe(2027);
    expect(bounds.endMonth.getMonth()).toBe(0);
  });
});
