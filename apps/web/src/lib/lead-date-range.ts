// The Lead Inbox's created-date filter, as pure functions (2026-12-16).
//
// The API already accepts a half-open `createdAt` window (`createdFrom`
// inclusive, `createdTo` exclusive - LeadFilterDtoSchema), because the
// dashboard needs the BROWSER's day rather than the database's UTC one. The
// inbox reuses that contract instead of adding a second date param.
//
// Two conversions live here so the page stays render-only:
//
//   DateRange (react-day-picker, local midnights)
//     -> { createdFrom, createdTo } as ISO instants, end-exclusive
//   DateRange <-> { from, to } as YYYY-MM-DD, the URL form
//
// The URL form is a plain local DATE, not an instant: a shared link that
// carried `2026-12-01T00:00:00+05:30` would mean one thing to the sender and
// another to a colleague in a different offset. Re-reading the day and
// re-deriving midnight keeps the link's meaning ("leads added on 1 Dec").
import type { DateRange } from 'react-day-picker';

import type { DateRangePreset } from '@paalstack/react-ui';

/** The window the API understands: a half-open [createdFrom, createdTo). */
export type CreatedWindow = { createdFrom: string; createdTo: string };

/** The URL form of one selected day, in the viewer's local calendar. */
export type DateParams = { from: string; to: string };

/**
 * Quick picks as day offsets from today (negative = backwards), the shape
 * DateRangePreset carries and the one the rail resolves with addDays(today, n).
 * Calendar-relative picks ("This week", "This month") are turned into offsets
 * against today first, so the list stays correct as the calendar moves.
 *
 * Day counts are INCLUSIVE of today on purpose: "Last 7 days" is -6..0 and holds
 * seven days; -7..0 would hold eight and the label would be off by one.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole-day offset from `today`'s local midnight to `target`'s. */
function dayOffset(today: Date, target: Date): number {
  return Math.round(
    (startOfLocalDay(target).getTime() - startOfLocalDay(today).getTime()) / DAY_MS,
  );
}

/**
 * The quick-pick list, in the order the rail shows it. Built against a real
 * `today` because "This week" and "This month" are calendar facts, not fixed day
 * counts: a static constant would be correct only on the day it was written.
 */
export function leadDatePresets(today: Date = new Date()): DateRangePreset[] {
  const year = today.getFullYear();
  const month = today.getMonth();
  const firstOfThisMonth = new Date(year, month, 1);
  const firstOfLastMonth = new Date(year, month - 1, 1);
  // Day 0 of this month is the last day of the previous one.
  const lastOfLastMonth = new Date(year, month, 0);
  // Sunday-based weeks, matching the calendar grid above the rail: a Monday-based
  // "This week" would highlight days the operator does not see as one week.
  const sinceSunday = today.getDay();
  const lastWeekEnd = sinceSunday + 1; // Saturday of the previous week

  return [
    { label: 'Today', from: 0, to: 0 },
    { label: 'Yesterday', from: -1, to: -1 },
    { label: 'Last 7 days', from: -6, to: 0 },
    { label: 'Last 14 days', from: -13, to: 0 },
    { label: 'Last 30 days', from: -29, to: 0 },
    { label: 'This week', from: -sinceSunday, to: 0 },
    { label: 'Last week', from: -(lastWeekEnd + 6), to: -lastWeekEnd },
    { label: 'This month', from: dayOffset(today, firstOfThisMonth), to: 0 },
    {
      label: 'Last month',
      from: dayOffset(today, firstOfLastMonth),
      to: dayOffset(today, lastOfLastMonth),
    },
  ];
}

/**
 * The window the calendar's month/year dropdowns may navigate, passed as
 * `calendarProps.startMonth` / `.endMonth`.
 *
 * DayPicker clamps its dropdowns to these, and without them the year list has no
 * floor or ceiling: a lead inbox only ever needs the last few years, so the range
 * is bounded (and the dropdown stays short enough to pick from).
 */
export function dateRangeCalendarBounds(today: Date = new Date()): {
  startMonth: Date;
  endMonth: Date;
} {
  return {
    startMonth: new Date(today.getFullYear() - 3, 0, 1),
    // The first of next month: DayPicker navigates MONTHS, and an endMonth before
    // the current one would hide today from the calendar.
    endMonth: new Date(today.getFullYear(), today.getMonth() + 1, 1),
  };
}

/** One preset's window as local midnights, resolved against `today`. */
export function rangeForPreset(preset: DateRangePreset, today: Date = new Date()): DateRange {
  const day = (offset: number): Date => {
    const date = startOfLocalDay(today);
    date.setDate(date.getDate() + offset);
    return date;
  };
  return { from: day(preset.from), to: day(preset.to) };
}

/**
 * The preset a range IS, if it is one exactly. Used to label the quick-select
 * from the range itself rather than from a second piece of state: picking the
 * same two days by hand shows the preset's name, and anything else shows the
 * placeholder, with nothing to keep in sync (the reported bug was a control
 * that kept displaying the previous pick).
 */
export function presetForRange(
  range: DateRange | undefined,
  presets: DateRangePreset[],
  today: Date = new Date(),
): DateRangePreset | undefined {
  if (range?.from === undefined) return undefined;
  const from = startOfLocalDay(range.from).getTime();
  const to = startOfLocalDay(range.to ?? range.from).getTime();
  return presets.find((preset) => {
    const resolved = rangeForPreset(preset, today);
    return (
      startOfLocalDay(resolved.from as Date).getTime() === from &&
      startOfLocalDay(resolved.to as Date).getTime() === to
    );
  });
}

function startOfLocalDay(date: Date): Date {
  const copy = new Date(date.getTime());
  copy.setHours(0, 0, 0, 0);
  return copy;
}

/**
 * The API window for a picked range, or null when nothing is picked.
 *
 * `to` is pushed to the NEXT local midnight so the whole last day is inside
 * the half-open window - a lead created at 23:59 on the end date must not be
 * excluded, which is exactly what passing the day's own midnight would do.
 * A range with only `from` (a half-finished click in the calendar) is treated
 * as that single day rather than dropped, so the list does not flicker back
 * to everything mid-selection.
 */
export function createdWindowForRange(range: DateRange | undefined): CreatedWindow | null {
  if (range?.from === undefined) return null;
  const from = startOfLocalDay(range.from);
  const to = startOfLocalDay(range.to ?? range.from);
  to.setDate(to.getDate() + 1);
  return { createdFrom: from.toISOString(), createdTo: to.toISOString() };
}

/** Local calendar day as YYYY-MM-DD (never UTC - that shifts the day in IST). */
export function toDateParam(date: Date): string {
  const year = `${date.getFullYear()}`.padStart(4, '0');
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** The URL pair for a picked range, or null when nothing is picked. */
export function rangeToParams(range: DateRange | undefined): DateParams | null {
  if (range?.from === undefined) return null;
  const to = range.to ?? range.from;
  return { from: toDateParam(range.from), to: toDateParam(to) };
}

/**
 * Rebuild a range from URL params. A malformed or absent param yields
 * undefined (no filter) instead of an Invalid Date, which would otherwise
 * reach `toISOString()` and throw during the first render of the page.
 */
export function rangeFromParams(from: string | null, to: string | null): DateRange | undefined {
  const start = parseDateParam(from);
  if (start === undefined) return undefined;
  return { from: start, to: parseDateParam(to) ?? start };
}

function parseDateParam(value: string | null): Date | undefined {
  if (value === null) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const [, year, month, day] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  // Reject 2026-02-31 and friends: Date rolls them over, the round trip does not.
  if (Number.isNaN(date.getTime())) return undefined;
  if (date.getMonth() !== Number(month) - 1 || date.getDate() !== Number(day)) return undefined;
  return startOfLocalDay(date);
}
