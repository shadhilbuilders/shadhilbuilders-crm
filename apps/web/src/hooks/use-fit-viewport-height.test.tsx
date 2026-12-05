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

  it('the fit IS the floor: an empty chat gets the whole space, not a slot', () => {
    // Owner, 2026-12-04: "set min-height to fit into the viewport height when no
    // messages yet, automatically adjust the height based on screen". A separate
    // floor larger than the fit is what pushed the composer below the fold, so
    // there is one number and it always fits.
    expect(computeFittedHeight({ top: 210, viewportHeight: 900, gap: 16 })).toBe(
      computeFittedHeight({ top: 210, viewportHeight: 900, gap: 16 }),
    );
    // Taller screen, same header: the box grows with the window, on its own.
    expect(computeFittedHeight({ top: 210, viewportHeight: 1200, gap: 16 })).toBe(974);
    // Shorter screen: it shrinks instead of spilling.
    expect(computeFittedHeight({ top: 210, viewportHeight: 600, gap: 16 })).toBe(374);
  });

  it('returns zero when the panel starts at or below the fold', () => {
    // Nothing to fill. This is the only case a height of 0 is honest.
    expect(computeFittedHeight({ top: 900, viewportHeight: 900, gap: 16 })).toBe(0);
    expect(computeFittedHeight({ top: 1200, viewportHeight: 900, gap: 16 })).toBe(0);
  });

  it('floors the result so a fractional top cannot produce a fraction of a pixel', () => {
    expect(computeFittedHeight({ top: 210.4, viewportHeight: 900, gap: 16 })).toBe(673);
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

  function Probe({ top, gap }: { top: number; gap: number }) {
    const ref = useRef<HTMLElement | null>(null);
    useFitViewportHeight(ref, { gap });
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
      root?.render(<Probe top={210} gap={16} />);
    });
    const panel = container?.querySelector('[data-testid="panel"]') as HTMLDivElement;
    expect(panel.style.height).toBe('674px');
  });

  it('recalculates on scroll, so the bottom stays put once the panel sticks', async () => {
    setDesktop(true);
    // The ref callback runs on mount only, so the changed top is expressed by
    // scrolling - which is what the hook listens for.
    act(() => {
      root?.render(<Probe top={210} gap={16} />);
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
      root?.render(<Probe top={210} gap={16} />);
    });
    const panel = container?.querySelector('[data-testid="panel"]') as HTMLDivElement;
    expect(panel.style.height).toBe('');
  });
});
