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
        // On a phone the popover takes the viewport width, not the calendar's
        // intrinsic one. The day grid inside is `table w-full` with `flex-1`
        // weekdays and square day buttons, so it grows to whatever box it is
        // given: at the old auto width (260px on a 375 viewport, which is the
        // 7 x 28px cell size the library ships) the cells were under the 44px
        // tap target and the grid looked cramped against the popover edges.
        // From sm up the two months plus the preset rail define the width, so it
        // goes back to sizing to content.
        className="max-h-(--available-height) w-[calc(100vw-1rem)] max-w-[calc(100vw-1rem)] overflow-y-auto p-0 sm:w-auto"
        data-qa="date-range-picker-popover"
      >
        {/* Calendar beside the rail from sm up, stacked below it on a phone, where
            two columns of presets cost less height than eight stacked rows. */}
        <div className="flex flex-col sm:flex-row">
          <Calendar
            data-qa="date-range-picker-calendar"
            // The calendar root ships `w-fit` and its day grid is an auto-layout
            // table sized by the cell, so widening the popover alone left the
            // grid at 196px inside a 359px box. Cell size is the lever: at phone
            // widths it is derived from the viewport, which makes the 7 columns
            // fill the popover exactly ((vw - 16px popover margins - 16px
            // calendar padding) / 7) and turns 28px cells into 44px+ tap targets.
            // From sm up the popover sizes to content and the library's own
            // --spacing(7) cell is right again.
            className="w-full [--cell-size:calc((100vw-2rem)/7)] sm:w-fit sm:[--cell-size:--spacing(7)]"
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
              {presets.map((preset, index) => {
                const active = preset.label === activePresetLabel;
                // An odd count leaves one item alone in the last phone row, which
                // reads as a hole. Let it take the row instead. The rail is a
                // single column from sm up, where the span would be meaningless.
                const orphan = index === presets.length - 1 && presets.length % 2 === 1;
                return (
                  <Button
                    key={preset.label}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-qa="date-range-preset-item"
                    data-active={active}
                    aria-pressed={active}
                    className={`justify-start gap-1.5 px-2 font-normal${orphan ? 'col-span-2 sm:col-span-1' : ''}`}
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
