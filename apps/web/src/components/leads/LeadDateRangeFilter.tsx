'use client';

import * as React from 'react';

import { format } from 'date-fns';
import type { DateRange } from 'react-day-picker';
import { Button, Calendar, PopoverContent, PopoverRoot, PopoverTrigger } from '@paalstack/react-ui';
import type { CalendarProps, DateRangePreset } from '@paalstack/react-ui';
import { LuCalendar, LuCheck, LuChevronDown } from '@paalstack/react-icons/lu';

/**
 * Created-date filter for the lead inbox: a calendar on the left and the quick
 * ranges on the right, in ONE popover (the pattern the owner pointed at, and the
 * one shadcn/flixlix ship).
 *
 * Built here from @paalstack/react-ui primitives rather than using the picker's
 * own `presets` prop. Two reasons, both verified against 1.7.2:
 *  1. That preset control is a Select whose trigger prints the raw `from::to`
 *     value after a pick (Base UI resolves a label only through an `items` map),
 *     so the operator saw "-1::-1" where a preset name belongs.
 *  2. It also swaps the calendar for a branch that drops `calendarProps`, which
 *     is how the month/year dropdowns went missing.
 * Composing the primitives here keeps the presets as a list with a check on the
 * active one, and keeps `calendarProps` (month/year dropdowns) on the calendar.
 */

/** Same shape the library formats with, so the trigger reads consistently. */
const DATE_FORMAT = 'MMM dd, yyyy';

/**
 * The trigger label, kept short on purpose: in the toolbar this control shares a
 * row with the search box and two filters, so its lane is ~230px on a tablet.
 * Printing the year twice ("Dec 10, 2026 - Dec 16, 2026") ellipsized the end of
 * the range there - measured at 768, 834 and 1024. So the year is said once
 * unless the range crosses a year, and the month is said once when both ends
 * share one.
 */
function formatRange(range: DateRange | undefined, fallback: string): string {
  const { from, to } = range ?? {};
  if (from === undefined) return fallback;
  if (to === undefined) return format(from, DATE_FORMAT);
  const oneYear = from.getFullYear() === to.getFullYear();
  const oneMonth = oneYear && from.getMonth() === to.getMonth();
  return [
    format(from, oneYear ? 'MMM dd' : DATE_FORMAT),
    format(to, oneMonth ? 'dd, yyyy' : DATE_FORMAT),
  ].join(' - ');
}

export type LeadDateRangeFilterProps = {
  /** The applied range, or undefined when the filter is off. */
  dateRange: DateRange | undefined;
  /** A range was picked on the calendar (or cleared). */
  onDateRangeChange: (range: DateRange | undefined) => void;
  /** Quick ranges, rendered in the rail beside the calendar. */
  presets: DateRangePreset[];
  /** A quick range was clicked. The caller owns what that range means. */
  onPresetPick: (preset: DateRangePreset) => void;
  /** Which preset the current range IS, so the rail can check it. */
  activePresetLabel?: string;
  /** 1 on a phone, 2 from md up (see the caller's breakpoint note). */
  numberOfMonths?: number;
  /** Passed straight through: caption dropdowns and their bounds live here. */
  calendarProps?: Omit<CalendarProps, 'mode' | 'selected' | 'onSelect' | 'numberOfMonths'>;
  /** Placeholder for the trigger when no range is applied. */
  placeholder?: string;
};

export function LeadDateRangeFilter({
  dateRange,
  onDateRangeChange,
  presets,
  onPresetPick,
  activePresetLabel,
  numberOfMonths = 2,
  calendarProps,
  placeholder = 'Filter by date',
}: LeadDateRangeFilterProps) {
  const [open, setOpen] = React.useState(false);
  const hasRange = dateRange?.from !== undefined;

  const label = formatRange(dateRange, placeholder);

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            data-qa="date-range-picker-button"
            data-empty={!hasRange}
            // The picker's trigger ships min-w-75 (300px); a toolbar lane on a
            // phone is not that wide, so this one is fluid from the start.
            className="data-[empty=true]:text-muted-foreground w-full min-w-0 justify-between px-2.5 text-left font-normal"
          >
            <span className="flex min-w-0 items-center gap-2">
              <LuCalendar className="size-4 shrink-0" aria-hidden />
              <span className="truncate">{label}</span>
            </span>
            <LuChevronDown className="size-4 shrink-0 opacity-50" aria-hidden />
          </Button>
        }
      />
      <PopoverContent
        align="start"
        className="w-auto max-w-[calc(100vw-1rem)] p-0"
        data-qa="date-range-picker-popover"
      >
        {/* Calendar beside the rail from sm up, stacked below it on a phone, where
            two columns of presets cost less height than eight stacked rows. */}
        <div className="flex flex-col sm:flex-row">
          <Calendar
            data-qa="date-range-picker-calendar"
            mode="range"
            defaultMonth={dateRange?.from}
            selected={dateRange}
            onSelect={onDateRangeChange}
            numberOfMonths={numberOfMonths}
            {...calendarProps}
          />
          <div
            className="border-t p-2 sm:max-h-[19rem] sm:w-40 sm:overflow-y-auto sm:border-t-0 sm:border-l"
            role="group"
            aria-label="Quick ranges"
          >
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-1">
              {presets.map((preset) => {
                const active = preset.label === activePresetLabel;
                return (
                  <Button
                    key={preset.label}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-qa="date-range-preset-item"
                    data-active={active}
                    aria-pressed={active}
                    className="justify-start gap-1.5 px-2 font-normal"
                    onClick={() => {
                      onPresetPick(preset);
                      // A preset is a complete answer: picking one closes the
                      // popover instead of leaving it open over the table.
                      setOpen(false);
                    }}
                  >
                    {/* Same width whether checked or not, so the labels line up. */}
                    <LuCheck
                      className={active ? 'size-4 shrink-0' : 'size-4 shrink-0 opacity-0'}
                      aria-hidden
                    />
                    <span className="truncate">{preset.label}</span>
                  </Button>
                );
              })}
            </div>
          </div>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}
