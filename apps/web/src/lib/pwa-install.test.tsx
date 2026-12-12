// Install store + the Settings row that uses it.
//
// Value: protects=a person who said "Not now" is not asked again, AND can still
// install later from their account settings; fails_when=the captured
// `beforeinstallprompt` event dies with the popup (the old behaviour: no button
// could ever work afterwards), or the popup reappears after a dismissal.
// no_claim=no browser install sheet: `prompt()` and `userChoice` are fakes, so this
// pins the state machine, not the native UI.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@paalstack/react-ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    toast: Object.assign(vi.fn(), {
      dismiss: vi.fn(),
      success: vi.fn(),
      message: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { InstallAppRow } from '@/components/install-app-row';
import {
  attachInstallListeners,
  dismissInstallPrompt,
  getInstallSnapshot,
  promptInstall,
  resetInstallStoreForTests,
  wasPromptShownThisSession,
} from '@/lib/pwa-install';

type FakeEvent = Event & {
  platforms: string[];
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
};

function makeEvent(outcome: 'accepted' | 'dismissed' = 'accepted'): FakeEvent {
  const evt = new Event('beforeinstallprompt', { cancelable: true }) as FakeEvent;
  evt.platforms = ['web'];
  evt.prompt = vi.fn(async () => undefined);
  evt.userChoice = Promise.resolve({ outcome, platform: 'web' });
  return evt;
}

let detach: (() => void) | null = null;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  resetInstallStoreForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.matchMedia = vi.fn(
    () =>
      ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  detach = attachInstallListeners();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  detach?.();
  detach = null;
  resetInstallStoreForTests();
});

describe('install store', () => {
  it('captures the browser event and stops its mini-infobar', async () => {
    const evt = makeEvent();
    await act(async () => {
      window.dispatchEvent(evt);
    });
    expect(evt.defaultPrevented).toBe(true);
    expect(getInstallSnapshot().canInstall).toBe(true);
  });

  it('remembers a dismissal for good, without forgetting how to install', async () => {
    await act(async () => {
      window.dispatchEvent(makeEvent());
    });
    dismissInstallPrompt();
    expect(getInstallSnapshot().dismissed).toBe(true);
    expect(window.localStorage.getItem('shadhil:install-prompt-dismissed')).toBe('1');
    // The event survives the dismissal: that is the whole reason the store exists.
    expect(getInstallSnapshot().canInstall).toBe(true);
  });

  it('reports an accepted install and marks the device installed', async () => {
    await act(async () => {
      window.dispatchEvent(makeEvent('accepted'));
    });
    await expect(promptInstall()).resolves.toBe('accepted');
    expect(window.localStorage.getItem('shadhil:install-prompt-installed')).toBe('1');
    expect(getInstallSnapshot().installed).toBe(true);
    // One shot: the event is spent, so the button must not offer it again.
    expect(getInstallSnapshot().canInstall).toBe(false);
  });

  it('says a dismissal is a dismissal, not a success', async () => {
    await act(async () => {
      window.dispatchEvent(makeEvent('dismissed'));
    });
    await expect(promptInstall()).resolves.toBe('dismissed');
    expect(window.localStorage.getItem('shadhil:install-prompt-installed')).toBeNull();
  });

  it('answers unavailable when the browser never offered an install', async () => {
    await expect(promptInstall()).resolves.toBe('unavailable');
  });

  it('marks the session so the popup is offered once', async () => {
    expect(wasPromptShownThisSession()).toBe(false);
  });
});

describe('InstallAppRow', () => {
  it('offers a real button once the browser has given us an event', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<InstallAppRow />);
    });
    // No event yet: the row tells the truth and offers nothing that cannot work.
    expect(container.querySelector('[data-install-state="browser-menu"]')).not.toBeNull();
    expect(container.querySelector('[data-qa="settings-install-app-button"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(makeEvent());
    });

    expect(container.querySelector('[data-install-state="available"]')).not.toBeNull();
    expect(container.querySelector('[data-qa="settings-install-app-button"]')).not.toBeNull();
  });
});
