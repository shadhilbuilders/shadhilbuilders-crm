import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SortableHeader } from './SortableHeader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  return container;
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
});

/** The smallest thing that behaves like a tanstack Column for this header. */
function fakeColumn(sorted: 'asc' | 'desc' | false) {
  const toggleSorting = vi.fn();
  return {
    column: {
      getIsSorted: () => sorted,
      toggleSorting,
    } as unknown as Parameters<typeof SortableHeader>[0]['column'],
    toggleSorting,
  };
}

describe('SortableHeader', () => {
  it('shows the column name and says out loud what the button does', async () => {
    const { column } = fakeColumn(false);
    const host = await mount(<SortableHeader column={column} title="Last Activity" />);

    const button = host.querySelector<HTMLButtonElement>('[data-qa="sortable-header"]');
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain('Last Activity');
    expect(button?.getAttribute('aria-label')).toBe('Sort by Last Activity');
    expect(button?.getAttribute('type')).toBe('button');
  });

  it('keeps its label readable on hover - the whole reason this exists', async () => {
    const { column } = fakeColumn(false);
    const host = await mount(<SortableHeader column={column} title="Name" />);
    const classes = host.querySelector('[data-qa="sortable-header"]')?.className ?? '';

    // The library's header painted full-strength ink over 10% of the same ink:
    // in this theme that is white on white, so the column name vanished exactly
    // while the pointer was on the thing you were about to click.
    expect(classes).not.toContain('secondary-foreground');
    // Ink and surface from different tokens, so contrast holds in both themes.
    expect(classes).toContain('hover:text-foreground');
    expect(classes).toContain('hover:bg-muted');
    expect(classes).toContain('focus-visible:ring-2');
  });

  it('asks the table for ascending first, then descending, then back', async () => {
    const unsorted = fakeColumn(false);
    const first = await mount(<SortableHeader column={unsorted.column} title="Name" />);
    await act(async () => {
      first
        .querySelector<HTMLButtonElement>('[data-qa="sortable-header"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(unsorted.toggleSorting).toHaveBeenCalledWith(false);

    const ascending = fakeColumn('asc');
    const second = await mount(<SortableHeader column={ascending.column} title="Name" />);
    await act(async () => {
      second
        .querySelector<HTMLButtonElement>('[data-qa="sortable-header"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(ascending.toggleSorting).toHaveBeenCalledWith(true);
  });

  it('draws a different arrow once the column is sorted', async () => {
    const { column: idle } = fakeColumn(false);
    const a = await mount(<SortableHeader column={idle} title="Name" />);
    const idleIcon = a.querySelector('[data-qa="sortable-header"] svg')?.outerHTML ?? '';

    const { column: asc } = fakeColumn('asc');
    const b = await mount(<SortableHeader column={asc} title="Name" />);
    const ascIcon = b.querySelector('[data-qa="sortable-header"] svg')?.outerHTML ?? '';

    expect(idleIcon).not.toBe('');
    expect(ascIcon).not.toBe('');
    expect(ascIcon).not.toBe(idleIcon);
  });
});
