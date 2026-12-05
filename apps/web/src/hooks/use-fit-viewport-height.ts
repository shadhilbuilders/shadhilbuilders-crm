'use client';

import { useEffect, type RefObject } from 'react';

/** Matches Tailwind's `lg` breakpoint - the two-column lead page. */
const DESKTOP_QUERY = '(min-width: 1024px)';

/**
 * Height for an element that should reach from where it starts down to `gap`
 * pixels above the bottom of the viewport.
 *
 * Kept pure and exported so the arithmetic is testable on its own.
 */
export function computeFittedHeight(args: {
  /** The element's top edge in viewport coordinates, post-sticky. */
  top: number;
  /** `window.innerHeight`, i.e. the visual viewport height in CSS px. */
  viewportHeight: number;
  /** Space to leave at the bottom. */
  gap: number;
}): number {
  const { top, viewportHeight, gap } = args;
  // The fit IS the floor (owner, 2026-12-04: "set min-height to fit into the
  // viewport height... automatically adjust based on screen"). A floor larger
  // than the fit is a floor that pushes the composer below the fold, which is
  // the bug this whole hook exists to kill - so there is only one number: the
  // space between where the panel starts and `gap` above the bottom.
  const fit = Math.floor(viewportHeight - top - gap);
  // Starts at or below the fold: there is nothing to fill, and a zero-height box
  // is honest about it. This only happens on a window so short that the page is
  // scrolled to the panel's own position.
  return Math.max(0, fit);
}

/**
 * Fill the rest of the viewport, from wherever this element currently starts to
 * `gap` px above the bottom.
 *
 * WHY THIS IS NOT A CSS CONSTANT. The chat panel sits under a page header whose
 * height changes (breadcrumb, title, tabs), and it is `sticky` from some scroll
 * position onward. That is two different starting offsets for the same box: a
 * single `h-[calc(100dvh-14rem)]` is only right for one of them, and when the
 * header grew the panel's bottom - the composer and the WhatsApp-window notice -
 * slid below the fold. `getBoundingClientRect().top` reports the post-sticky
 * position, so measuring it gives the correct height in both states.
 *
 * Only on desktop: below `lg` the panel sits in normal flow under the lead
 * details, where a viewport-tall box would be wrong.
 */
export function useFitViewportHeight(
  ref: RefObject<HTMLElement | null>,
  options: { gap?: number } = {},
): void {
  const { gap = 16 } = options;

  useEffect(() => {
    const el = ref.current;
    if (el === null) return;

    const desktop = window.matchMedia(DESKTOP_QUERY);
    let frame = 0;
    let lastWritten = Number.NaN;

    const apply = (): void => {
      frame = 0;
      if (!desktop.matches) {
        // Below the two-column breakpoint the panel sits in flow under the lead
        // details; a viewport-tall box there would be wrong.
        el.style.height = '';
        lastWritten = Number.NaN;
        return;
      }
      const height = computeFittedHeight({
        top: el.getBoundingClientRect().top,
        viewportHeight: window.innerHeight,
        gap,
      });
      // Writing an unchanged height every scroll frame is what turns a cheap
      // handler into jank: the browser then re-runs layout for nothing.
      if (height === lastWritten) return;
      lastWritten = height;
      el.style.height = `${height}px`;
    };

    const schedule = (): void => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(apply);
    };

    apply();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    desktop.addEventListener('change', schedule);

    // The header above can reflow on its own (query resolves, banner appears)
    // without any window resize, which moves the panel's start down the page.
    // Guarded: jsdom has no ResizeObserver, and an environment without it should
    // lose the extra trigger, not the whole panel.
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(document.body);

    return () => {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      desktop.removeEventListener('change', schedule);
      observer?.disconnect();
      if (frame !== 0) window.cancelAnimationFrame(frame);
      el.style.height = '';
    };
  }, [ref, gap]);
}
