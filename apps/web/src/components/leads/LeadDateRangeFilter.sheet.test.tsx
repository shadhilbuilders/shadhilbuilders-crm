// The phone branch of the date filter (2026-12-17): a bottom sheet, not a popover.
//
// Why this test exists: the container swap is invisible in the popover tests,
// because src/test/idb-setup.ts stubs matchMedia to "matches: false" - so the
// whole suite would keep passing if the phone branch were deleted. And the real
// reason the branch exists is measurable only in a browser (the sheet is bounded
// by the viewport, a popover by the room around the toolbar button), so what is
// worth pinning here is the wiring: phone width renders a dialog labelled
// "Filter by date", it carries the same panel, and picking a quick range closes
// it and reports the pick.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { leadDatePresets } from '@/lib/lead-date-range';
import { LeadDateRangeFilter } from './LeadDateRangeFilter';

const PRESETS = leadDatePresets(new Date(2026, 11, 17));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const originalMatchMedia = window.matchMedia;

/** A phone: the component's own media query has to be the one that matches. */
function asPhone(phone: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: phone && query.includes('max-width'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

function mount(props: Partial<Parameters<typeof LeadDateRangeFilter>[0]> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <LeadDateRangeFilter
        dateRange={undefined}
        onDateRangeChange={() => {}}
        presets={PRESETS}
        onPresetPick={() => {}}
        {...props}
      />,
    );
  });
}

function click(target: Element): void {
  act(() => {
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  asPhone(true);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
});

describe('LeadDateRangeFilter on a phone', () => {
  it('opens a bottom sheet, not a popover', () => {
    mount();
    const trigger = document.querySelector('[data-qa="date-range-picker-button"]');
    expect(trigger).not.toBeNull();
    click(trigger as Element);

    expect(document.querySelector('[data-qa="date-range-sheet"]')).not.toBeNull();
    expect(document.querySelector('[data-qa="date-range-picker-popover"]')).toBeNull();
  });

  it('names the sheet for screen readers instead of opening an unnamed dialog', () => {
    mount();
    click(document.querySelector('[data-qa="date-range-picker-button"]') as Element);
    const sheet = document.querySelector('[data-qa="date-range-sheet"]') as HTMLElement;
    const labelledBy = sheet.getAttribute('aria-labelledby');
    const label = labelledBy === null ? null : document.getElementById(labelledBy);
    expect(label?.textContent).toBe('Filter by date');
  });

  it('carries the calendar and all nine quick ranges, same as the popover', () => {
    mount();
    click(document.querySelector('[data-qa="date-range-picker-button"]') as Element);
    expect(document.querySelector('[data-qa="date-range-picker-calendar"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-qa="date-range-preset-item"]')).toHaveLength(
      PRESETS.length,
    );
  });

  it('reports the pick and closes the sheet', () => {
    const onPresetPick = vi.fn();
    mount({ onPresetPick });
    click(document.querySelector('[data-qa="date-range-picker-button"]') as Element);

    const first = document.querySelector('[data-qa="date-range-preset-item"]') as HTMLElement;
    click(first);

    expect(onPresetPick).toHaveBeenCalledTimes(1);
    const picked = onPresetPick.mock.calls[0]?.[0] as { label: string };
    expect(picked.label).toBe(PRESETS[0]?.label);
    expect(document.querySelector('[data-qa="date-range-sheet"]')).toBeNull();
  });

  it('still renders a popover from sm up, so the sheet is a phone branch and not a replacement', () => {
    asPhone(false);
    mount();
    click(document.querySelector('[data-qa="date-range-picker-button"]') as Element);
    expect(document.querySelector('[data-qa="date-range-picker-popover"]')).not.toBeNull();
    expect(document.querySelector('[data-qa="date-range-sheet"]')).toBeNull();
  });
});
