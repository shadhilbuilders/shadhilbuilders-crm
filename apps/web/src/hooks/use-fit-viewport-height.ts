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
  /**
   * Shortest the element may get, in px (owner, 2026-12-08). On a short window
   * the fit alone can shrink the chat to a 200px slot; this keeps it a panel.
   */
  minHeight?: number;
}): number {
  const { top, viewportHeight, gap, minHeight = 0 } = args;
  // The fit is the number that keeps the bottom of the box on screen - a floor
  // LARGER than the fit is what once pushed the composer below the fold, which
  // is the bug this hook exists to kill. So a floor is only allowed to win when
  // the hook also unpins the element (see useFitViewportHeight): the box grows,
  // the page scrolls, and the composer stays reachable.
  const fit = Math.floor(viewportHeight - top - gap);
  // Starts at or below the fold: there is nothing to fill, and a zero-height box
  // is honest about it. This only happens on a window so short that the page is
  // scrolled to the panel's own position.
  if (fit <= 0) return 0;
  return Math.max(fit, Math.max(0, Math.floor(minHeight)));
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
 *
 * `minHeight` keeps the box a panel on a short window, where the fit alone can
 * leave a 200px slot. When the floor wins the element is also unpinned, so the
 * bottom of the box stays reachable by scrolling.
 */
export function useFitViewportHeight(
  ref: RefObject<HTMLElement | null>,
  options: { gap?: number; minHeight?: number } = {},
): void {
  const { gap = 16, minHeight = 0 } = options;

  useEffect(() => {
    let detach: (() => void) | null = null;

    const attach = (el: HTMLElement): (() => void) => {
      const desktop = window.matchMedia(DESKTOP_QUERY);
      let frame = 0;
      let lastWritten = Number.NaN;

      const apply = (): void => {
        frame = 0;
        if (!desktop.matches) {
          // Below the two-column breakpoint the panel sits in flow under the lead
          // details; a viewport-tall box there would be wrong.
          el.style.height = '';
          el.style.position = '';
          lastWritten = Number.NaN;
          return;
        }
        const measured = {
          top: el.getBoundingClientRect().top,
          viewportHeight: window.innerHeight,
        };
        const fit = computeFittedHeight({ ...measured, gap });
        const height = computeFittedHeight({ ...measured, gap, minHeight });
        // Writing an unchanged height every scroll frame is what turns a cheap
        // handler into jank: the browser then re-runs layout for nothing.
        if (height === lastWritten) return;
        lastWritten = height;
        el.style.height = `${height}px`;
        // The floor beat the fit - the box is now taller than the space left
        // below it. Pinning that box to the top would put its bottom (the composer)
        // out of reach, so it stops sticking and the page scrolls instead.
        // `position: static` overrides the `lg:sticky` class, and '' hands control
        // back to it.
        el.style.position = height > fit ? 'static' : '';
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
    };

    /**
     * The panel does not exist on the first render of a RELOAD: the lead query is
     * still in flight, so the page renders its pending state and the aside mounts
     * a tick later. A one-shot `ref.current` check therefore returned before
     * attaching anything, and the panel stayed unsized until the next resize -
     * which is exactly the report "the max-height works, but not after a reload".
     *
     * A client-side visit hid it, because the lead was already in the query cache
     * and the first render of the page already had the aside.
     */
    const tryAttach = (): boolean => {
      const el = ref.current;
      if (el === null) return false;
      detach = attach(el);
      return true;
    };

    let watcher: MutationObserver | null = null;
    if (!tryAttach() && typeof MutationObserver === 'function') {
      watcher = new MutationObserver(() => {
        if (tryAttach()) {
          watcher?.disconnect();
          watcher = null;
        }
      });
      watcher.observe(document.body, { childList: true, subtree: true });
    }

    return () => {
      watcher?.disconnect();
      detach?.();
    };
  }, [ref, gap, minHeight]);
}
