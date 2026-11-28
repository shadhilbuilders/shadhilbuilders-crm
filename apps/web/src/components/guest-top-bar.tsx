'use client';

// GuestTopBar - shared brand header for every guest-facing page.
//
// Surfaces that render it: (guest) routes (/login,
// /change-password, /offline), not-found. Authenticated pages use the
// AppShell sidebar + AppHeader instead (this component is intentionally
// NOT mounted there - the sidebar owns brand there).
//
// Left: logo-with-bg.png inside a fixed-height row - the asset is a
// full horizontal lockup (wordmark + tagline on a white tile), so it
// renders as a rounded, bordered chip whose height drives the scale;
// the tagline stays legible because the chip is 40px tall, unlike the
// 28px sidebar mark where the tagline smudges.
// Right: the ThemeToggle icon button (the same one the authenticated
// topbar uses) - theme is switchable BEFORE sign-in too, since the
// OS default can be wrong and the user shouldn't have to authenticate
// to fix eye-gouging contrast.
//
// Layout: the inner row uses the app's standard container pattern
// (`container mx-auto w-full max-w-7xl px-4`, same as
// (app)/layout.tsx) so the bar's content aligns with the app content
// column on wide screens instead of hugging the viewport edge.
//
// The bar is deliberately minimal: no nav links (an unauthenticated
// visitor has nowhere else to go), no user menu. Layout wrapper
// (min-h + centering) lives in (guest)/layout.tsx so each page
// only renders its own content.
import Image from 'next/image';

import { ThemeToggle } from '@/components/theme-toggle';
import Link from 'next/link';

export function GuestTopBar({ trailing }: { trailing?: React.ReactNode } = {}) {
  return (
    <header
      data-qa="guest-topbar"
      // T-SafeArea: `sticky top-0` pins this to the viewport's physical top
      // edge, which on iOS (notch / Dynamic Island / status bar - the
      // `statusBarStyle: 'black-translucent'` config lets content draw
      // under it) sits BEHIND the camera cutout unless the header itself
      // reserves that space. pt-[max(...)] grows the header's own box
      // (not a margin, so the sticky position math still anchors at the
      // true viewport top) by env(safe-area-inset-top) - same fix already
      // applied to AppHeader for the authenticated shell.
      className="border-border bg-background sticky top-0 z-40 border-b pt-[max(0px,env(safe-area-inset-top))]"
    >
      {/* T-SafeArea: the row below the inset is the guest bar's CONTENT BAND.
          h-19 (4.75rem) gave the brand lockup 8px of air either side, less than
          the app header gives its controls, so the clamped term below adds band -
          clamped to 0 wherever there is no top inset, the same idiom as
          AppHeader in this bar's own units. It is 2rem, the same amount every
          top bar in the app now uses (AppHeader, the portal header and the site
          capture header), so all four breathe alike. Measured in Chromium:
          4.75rem with no inset (desktop and Safari tabs unchanged), 6.75rem at
          a 59px inset. */}
      <div className="container mx-auto flex h-[calc(4.75rem+min(2rem,env(safe-area-inset-top)))] w-full max-w-7xl items-center justify-between gap-3 px-4">
        <div className="flex h-15 min-w-0 items-center gap-2" data-qa="guest-brand">
          {/* Transparent lockup (logo.png - tight 4% padding, wordmark +
              tagline) on a FIXED LIGHT chip: the PNG's navy letters are
              hard-coded, so the surface behind them must stay light in
              both themes. bg-card is theme-dependent (near-black in dark
              mode → navy-on-navy contrast failure, found in-browser);
              bg-white + a subtle border reads as a brand plate instead. */}
          <Link
            href="/"
            className="border-border my-1 inline-flex h-full items-center overflow-hidden rounded-lg border bg-white px-3 py-2 dark:bg-white"
          >
            <Image
              src="/brand/logo.png"
              alt="Shadhil Builders"
              width={140}
              height={42}
              priority
              className="h-12 w-auto object-contain"
              data-qa="guest-brand-logo"
              loading="eager"
            />
          </Link>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ThemeToggle />
          {/* Optional slot for surfaces that have no app shell but still need to
              offer the account menu (the 404 page: sign out from a dead end).
              Guest-only pages pass nothing, so the bar is unchanged there. */}
          {trailing}
        </div>
      </div>
    </header>
  );
}
