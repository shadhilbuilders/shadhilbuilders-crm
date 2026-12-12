'use client';

import { useEffect } from 'react';
import { Button, toast } from '@paalstack/react-ui';
import { LuDownload, LuX } from '@paalstack/react-icons/lu';

import {
  attachInstallListeners,
  dismissInstallPrompt,
  getInstallSnapshot,
  markPromptShownThisSession,
  promptInstall,
  subscribeInstall,
  wasPromptShownThisSession,
} from '@/lib/pwa-install';

/**
 * Stable sonner id. Repeat events UPDATE this toast instead of appending a new
 * one, which is the second line of defence behind the session latch.
 */
const TOAST_ID = 'shadhil-install-prompt';

/**
 * The once-per-session install popup (D4, reworked 2026-12-12).
 *
 * WHAT CHANGED AND WHY: the popup used to own the `beforeinstallprompt` event. The
 * moment a person clicked "Not now" - or loaded a page after the toast had been
 * suppressed - that event was gone, and the only way back to installing was the
 * browser's own menu, which almost nobody finds. The event now lives in
 * lib/pwa-install, captured by a listener that outlives this toast; the popup is
 * one consumer, and the Settings page has a button that uses the same store.
 *
 * "Not now" is durable: it writes a localStorage flag, so the popup stays away on
 * this device from then on. The Settings button remains, which is exactly what the
 * owner asked for: "if they want they can go to user setting page and install".
 *
 * Chromium re-emits `beforeinstallprompt` on every qualifying page load, so three
 * gates keep this to one toast: the durable dismissal, a session latch (repeat
 * events across navigations), and a stable sonner id (any event that slips through
 * replaces the toast instead of stacking). `preventDefault()` still fires on EVERY
 * event so the browser's mini-infobar never competes with our offer.
 */
export const InstallPrompt = () => {
  useEffect(() => {
    const detach = attachInstallListeners();

    const offer = (): void => {
      const state = getInstallSnapshot();
      // Installed elsewhere in this tab (or in another tab, via the same event):
      // take the offer down rather than leaving a toast inviting an install that
      // has already happened.
      if (state.installed) {
        toast.dismiss(TOAST_ID);
        return;
      }
      if (!state.canInstall || state.dismissed) return;
      if (wasPromptShownThisSession()) return;
      markPromptShownThisSession();

      const toastId = toast(
        <div className="flex w-full items-center gap-3 motion-reduce:transition-none">
          <LuDownload className="h-5 w-5 shrink-0" aria-hidden="true" />
          <p className="flex-1 text-sm">Install Shadhil CRM for offline use</p>
          <Button
            size="sm"
            onClick={() => {
              // Dismiss FIRST, then ask: Samsung Internet resolves prompt() but can
              // hang on userChoice forever, and leaving the toast up until then made
              // the button look dead while the native sheet was already on screen.
              toast.dismiss(toastId);
              void promptInstall();
            }}
          >
            Install
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              // Durable: no more popups on this device. The Settings row still
              // offers the install, so this is "not now", never "never".
              dismissInstallPrompt();
              toast.dismiss(toastId);
            }}
            aria-label="Not now"
          >
            <LuX className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>,
        {
          id: TOAST_ID,
          duration: Infinity,
          position: 'bottom-center',
          className: 'motion-reduce:transition-none',
          closeButton: false,
        },
      );
    };

    // The event may already be captured (this component can mount after the
    // browser fired it), so offer once now and once per change.
    const unsubscribe = subscribeInstall(offer);
    offer();

    return () => {
      unsubscribe();
      detach();
    };
  }, []);

  return null;
};
