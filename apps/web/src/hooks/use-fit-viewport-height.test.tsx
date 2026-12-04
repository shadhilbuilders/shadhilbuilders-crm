import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { computeFittedHeight, useFitViewportHeight } from './use-fit-viewport-height';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('computeFittedHeight', () => {
  it('fills from the element top to the gap above the bottom', () => {
    // 900px window, panel starts at 210px, 16px of breathing room at the bottom.
    expect(computeFittedHeight({ top: 210, viewportHeight: 900, gap: 16 })).toBe(674);
  });

  it('grows once the panel sticks to the top', () => {
    // Same window, page scrolled, panel stuck at 80px: 130px more room, which is
    // exactly what a CSS constant cannot know about.
    expect(computeFittedHeight({ top: 80, viewportHeight: 900, gap: 16 })).toBe(804);
  });

  it('never returns less than the caller floor', () => {
    expect(computeFittedHeight({ top: 700, viewportHeight: 700, gap: 16, minHeight: 320 })).toBe(
      320,
    );
  });

  it('floors the result so a fractional top cannot produce a fraction of a pixel', () => {
    expect(computeFittedHeight({ top: 210.4, viewportHeight: 900, gap: 16 })).toBe(673);
  });

  it('never goes below a fraction of the viewport, even when the header is tall', () => {
    // 900px window, panel starts at 430px: only 454px of room. The 55% floor is
    // 495, so the panel takes 495 and the page scrolls - the chat is not
    // squeezed into the leftover space (owner, 2026-12-04).
    expect(
      computeFittedHeight({
        top: 430,
        viewportHeight: 900,
        gap: 16,
        minHeight: 320,
        minViewportFraction: 0.55,
      }),
    ).toBe(495);
  });

  it('takes the larger of the px floor and the viewport floor', () => {
    // Squat window where 320px beats 55% of 500px (275).
    expect(
      computeFittedHeight({
        top: 400,
        viewportHeight: 500,
        gap: 16,
        minHeight: 320,
        minViewportFraction: 0.55,
      }),
    ).toBe(320);
    // Tall window where 55% of 1200px (660) beats 320.
    expect(
      computeFittedHeight({
        top: 900,
        viewportHeight: 1200,
        gap: 16,
        minHeight: 320,
        minViewportFraction: 0.55,
      }),
    ).toBe(660);
  });
});

describe('useFitViewportHeight', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const originalMatchMedia = window.matchMedia;
  const originalInnerHeight = window.innerHeight;

  function setDesktop(isDesktop: boolean): void {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: isDesktop,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
  }

  function Probe({ top, gap, minHeight }: { top: number; gap: number; minHeight: number }) {
    const ref = useRef<HTMLElement | null>(null);
    useFitViewportHeight(ref, { gap, minHeight });
    return (
      <div
        data-testid="panel"
        ref={(node) => {
          ref.current = node;
          if (node !== null) {
            // jsdom lays nothing out; the panel's start is the one measurement
            // the hook takes, so it is the one thing worth stubbing.
            node.getBoundingClientRect = () =>
              ({
                top,
                bottom: top,
                left: 0,
                right: 0,
                width: 0,
                height: 0,
                x: 0,
                y: top,
              }) as DOMRect;
          }
        }}
      />
    );
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    container = null;
    root = null;
    window.matchMedia = originalMatchMedia;
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: originalInnerHeight,
    });
  });

  it('writes the measured height on the element', () => {
    setDesktop(true);
    act(() => {
      root?.render(<Probe top={210} gap={16} minHeight={0} />);
    });
    const panel = container?.querySelector('[data-testid="panel"]') as HTMLDivElement;
    expect(panel.style.height).toBe('674px');
  });

  it('recalculates on scroll, so the bottom stays put once the panel sticks', async () => {
    setDesktop(true);
    // The ref callback runs on mount only, so the changed top is expressed by
    // scrolling - which is what the hook listens for.
    act(() => {
      root?.render(<Probe top={210} gap={16} minHeight={0} />);
    });
    const panel = container?.querySelector('[data-testid="panel"]') as HTMLDivElement;
    expect(panel.style.height).toBe('674px');

    // Stuck at the sticky offset: same element, new top.
    panel.getBoundingClientRect = () =>
      ({ top: 80, bottom: 80, left: 0, right: 0, width: 0, height: 0, x: 0, y: 80 }) as DOMRect;
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    });
    expect(panel.style.height).toBe('804px');
  });

  it('leaves the height alone below the lg breakpoint', () => {
    setDesktop(false);
    act(() => {
      root?.render(<Probe top={210} gap={16} minHeight={0} />);
    });
    const panel = container?.querySelector('[data-testid="panel"]') as HTMLDivElement;
    expect(panel.style.height).toBe('');
  });
});
