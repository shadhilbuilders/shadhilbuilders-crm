'use client';

import * as React from 'react';

import { format } from 'date-fns';
import type { DateRange } from 'react-day-picker';
import {
  Button,
  Calendar,
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetRoot,
  SheetTitle,
  SheetTrigger,
} from '@paalstack/react-ui';
import type { CalendarProps, DateRangePreset } from '@paalstack/react-ui';
import { LuCalendar, LuCheck, LuChevronDown } from '@paalstack/react-icons/lu';

import { useMediaQuery } from '@/lib/use-media-query';

/**
 * Created-date filter for the lead inbox: a calendar with the quick ranges beside
 * it (the pattern the owner pointed at, and the one shadcn/flixlix ship).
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
 *
 * Two containers, one panel. From sm up it is a popover anchored to the toolbar
 * button; on a phone it is a bottom sheet, because a popover can only use the
 * room left above or below a button that sits mid-screen (~426px above, ~380px
 * below on a 390x844 phone) and the full-width calendar plus nine quick ranges
 * needs ~557px. The sheet is bounded by the viewport instead, so the whole
 * control is on screen when it opens, with nothing to scroll.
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
  /** Quick ranges, rendered beside the calendar. */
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

  // Matches the `sm` breakpoint the panel's own layout switches on, so the
  // container and the panel never disagree about which side of it they are on.
  // False until the first effect runs, which is the SSR-safe branch: the popover
  // and the sheet render the same trigger, so the swap is invisible.
  const isPhone = useMediaQuery('(max-width: 639px)');

  const label = formatRange(dateRange, placeholder);

  const trigger = (
    <Button
      type="button"
      variant="outline"
      data-qa="date-range-picker-button"
      data-empty={!hasRange}
      // The picker's trigger ships min-w-75 (300px); a toolbar lane on a phone is
      // not that wide, so this one is fluid from the start.
      className="data-[empty=true]:text-muted-foreground w-full min-w-0 justify-between px-2.5 text-left font-normal"
    >
      <span className="flex min-w-0 items-center gap-2">
        <LuCalendar className="size-4 shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
      </span>
      <LuChevronDown className="size-4 shrink-0 opacity-50" aria-hidden />
    </Button>
  );

  const panel = (
    /* Calendar above the rail on a phone (two columns of presets cost less
       height than nine stacked rows), beside it from sm up. */
    <div className="flex flex-col sm:flex-row">
      <Calendar
        data-qa="date-range-picker-calendar"
        // The calendar root ships `w-fit` and its day grid is an auto-layout
        // table sized by `--cell-size`, which the library sets to 28px: that is
        // what held the whole control at 260px on a 375 viewport, under the 44px
        // tap target. Below sm the cell is derived from the viewport so the seven
        // columns fill the sheet exactly ((viewport - the calendar's own p-2
        // padding, 1rem) / 7); from sm up the container sizes to content and the
        // library's --spacing(7) is right again.
        className="w-full [--cell-size:calc((100vw-1rem)/7)] sm:w-fit sm:[--cell-size:--spacing(7)]"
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
            // reads as a hole. Let it take the row instead. The rail is a single
            // column from sm up, where the span would be meaningless.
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
                  // container instead of leaving it open over the table.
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
  );

  if (isPhone) {
    return (
      <SheetRoot open={open} onOpenChange={setOpen}>
        <SheetTrigger render={trigger} />
        <SheetContent
          side="bottom"
          // Just short of the viewport, rounded on top so it reads as a sheet
          // over the page rather than a new screen. 90dvh was too tight: the panel
          // needs ~621px and a 640px-tall phone gave it 576, cutting the last
          // quick range. overflow-y-auto stays as the valve for a landscape phone.
          className="max-h-[calc(100dvh-0.5rem)] gap-0 overflow-y-auto rounded-t-xl p-0 pb-[env(safe-area-inset-bottom)]"
          data-qa="date-range-sheet"
        >
          <SheetHeader className="border-b px-3 py-2">
            <SheetTitle className="text-sm font-medium">Filter by date</SheetTitle>
            <SheetDescription className="sr-only">
              Pick a range on the calendar, or choose one of the quick ranges.
            </SheetDescription>
          </SheetHeader>
          {panel}
        </SheetContent>
      </SheetRoot>
    );
  }

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={trigger} />
      <PopoverContent
        align="start"
        // `w-auto` is load-bearing: PopoverContent ships `w-72` (288px), and at
        // that width the 584px panel (two months plus the preset rail) overflows
        // the popover box - the calendar draws outside its own border, the rail is
        // pushed past the right edge and the whole thing runs off a 1280 viewport.
        // Measured with the base width in place: popover 288 wide beside a 424
        // calendar starting at the same x.
        className="w-auto max-w-[calc(100vw-1rem)] p-0"
        data-qa="date-range-picker-popover"
      >
        {panel}
      </PopoverContent>
    </PopoverRoot>
  );
}
