'use client';

import { Button } from '@paalstack/react-ui';
import { LuArrowDown, LuArrowUp, LuChevronsUpDown } from '@paalstack/react-icons/lu';
import type { Column } from '@tanstack/react-table';

/**
 * A sortable table header that keeps its label readable on hover.
 *
 * WHY NOT `DataTableColumnHeaderToggle` FROM THE LIBRARY. That component paints
 * its hover state as `hover:text-secondary-foreground` over
 * `hover:bg-secondary-foreground/10`, i.e. full-strength ink on 10% of the same
 * ink. It only works when that token is dark: in the light theme here it renders
 * white on white, so the column name vanishes the moment the pointer is over the
 * header you are about to click. Measured on 2026-12-13: idle `lab(44.7 …)`,
 * hovered `lab(98.3 0 0)` over `oklab(0.985 … / 0.1)`.
 *
 * Sorting itself is server-side (T-SRVPG): the header only reports the intent,
 * and the page refetches with `sortBy`/`sortDir`. The arrow is decoration -
 * `aria-sort` on the header cell is what a screen reader announces.
 */
export function SortableHeader<TData, TValue>({
  column,
  title,
}: {
  column: Column<TData, TValue>;
  title: string;
}) {
  const sorted = column.getIsSorted();

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => column.toggleSorting(sorted === 'asc')}
      // Ordered last on purpose: these override the ghost variant's own colours,
      // and `cn` keeps the later class when both set the same property.
      className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring -ml-3 h-8 gap-1.5 rounded-md px-2.5 font-medium focus-visible:ring-2 focus-visible:outline-none"
      data-qa="sortable-header"
      aria-label={`Sort by ${title}`}
    >
      {title}
      {sorted === 'asc' ? (
        <LuArrowUp className="size-3.5" aria-hidden />
      ) : sorted === 'desc' ? (
        <LuArrowDown className="size-3.5" aria-hidden />
      ) : (
        <LuChevronsUpDown className="size-3.5 opacity-40" aria-hidden />
      )}
    </Button>
  );
}
