'use client';

// The install button that lives on the account settings page (owner, 2026-12-12).
//
// The popup asks once and can be waved away; this is the way back. It reads the
// same store the popup does, so the captured `beforeinstallprompt` event is still
// usable here even after the popup was dismissed - which is the whole point.
//
// WHAT EACH STATE SAYS, AND WHY NONE OF THEM IS A DEAD BUTTON:
//   installed      no button; the row states the app is on this device.
//   canInstall      a real button, because the browser gave us a live event.
//   iOS tab         no button; Share -> Add to Home Screen is the only route and
//                   a button that cannot work is a lie.
//   anything else   no button; the browser's own menu is the only route, and the
//                   row says so instead of pretending.
import { useEffect, useSyncExternalStore } from 'react';
import { Button, toast } from '@paalstack/react-ui';
import { LuDownload } from '@paalstack/react-icons/lu';

import {
  attachInstallListeners,
  getInstallSnapshot,
  promptInstall,
  subscribeInstall,
} from '@/lib/pwa-install';

export function useInstallState(): ReturnType<typeof getInstallSnapshot> {
  const state = useSyncExternalStore(subscribeInstall, getInstallSnapshot, getInstallSnapshot);
  useEffect(() => {
    // The listener is attached once for the whole app by InstallPrompt; attaching
    // here too keeps this page correct if it ever renders without that shell.
    return attachInstallListeners();
  }, []);
  return state;
}

export async function installApp(): Promise<void> {
  const outcome = await promptInstall();
  if (outcome === 'accepted') toast.success('Installing. Look for the app on your home screen.');
  else if (outcome === 'dismissed')
    toast.message('Install cancelled. You can try again here any time.');
  else {
    toast.error(
      'This browser is not offering an install right now. Use its menu: Install app, or Add to Home screen.',
    );
  }
}

export function InstallAppRow() {
  const state = useInstallState();

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3"
      data-qa="settings-install-app"
      data-install-state={
        state.installed
          ? 'installed'
          : state.canInstall
            ? 'available'
            : state.iosNeedsHomeScreen
              ? 'ios-manual'
              : 'browser-menu'
      }
    >
      <div className="space-y-0.5">
        <p className="text-sm font-medium">Install the app</p>
        <p className="text-muted-foreground text-xs">
          {state.installed
            ? 'The app is installed on this device and opens without the browser bar.'
            : state.canInstall
              ? 'Adds an icon to this device that opens the CRM directly, and keeps working on a weak connection.'
              : state.iosNeedsHomeScreen
                ? 'On iPhone and iPad, open this site in Safari, tap Share, then "Add to Home Screen". Apple does not let a page install itself.'
                : 'This browser has not offered an install yet. Use its menu: "Install app" (Chrome and Edge) or "Add to Home screen" (Firefox).'}
        </p>
      </div>
      {state.canInstall ? (
        <Button
          type="button"
          size="sm"
          onClick={() => void installApp()}
          leftIcon={<LuDownload className="size-4" aria-hidden />}
          data-qa="settings-install-app-button"
        >
          Install app
        </Button>
      ) : state.installed ? (
        <span className="text-muted-foreground text-xs" data-qa="settings-install-app-installed">
          Installed
        </span>
      ) : null}
    </div>
  );
}
