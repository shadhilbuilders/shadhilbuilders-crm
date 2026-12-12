'use client';

// One place that holds the browser's install affordance.
//
// WHY THIS IS NOT INSIDE THE POPUP COMPONENT (owner, 2026-12-12): Chromium hands
// out `beforeinstallprompt` once, early, and the event is only usable from the
// listener that received it. While that listener lived inside the toast, a user
// who clicked "Not now" - or who simply loaded a page after the toast had been
// suppressed - lost the only handle the page will ever get. The Settings page
// could then only tell them to go hunting in the browser's menu.
//
// So the event is captured here, once, by a listener that outlives the popup, and
// the popup becomes one consumer of it. The dismissal is durable (localStorage),
// which is the other half of the owner's ask: "if user click not now don't show
// that install prompt popup ... if they want they can go to user setting page".

/** Non-standard Chromium event; typed to the part this app uses. */
export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt: () => Promise<void>;
}

/** Durable: the person said "Not now". The popup stays away; the button stays. */
const DISMISSED_KEY = 'shadhil:install-prompt-dismissed';
/** Durable: the app is installed on this device. */
const INSTALLED_KEY = 'shadhil:install-prompt-installed';
/** Session: the popup was already offered in this browser session. */
const SHOWN_KEY = 'shadhil:install-prompt-shown';
/** Bump to re-offer after a meaningful install improvement. */
export const PROMPT_VERSION = 'pwa-v1';

export type InstallState = {
  /** The browser has handed us an event we can still call prompt() on. */
  canInstall: boolean;
  /** Running as an installed app, or marked installed by an earlier visit. */
  installed: boolean;
  /** The popup was dismissed for good on this device. */
  dismissed: boolean;
  /** iPhone/iPad in a browser tab: install exists, but only via Share. */
  iosNeedsHomeScreen: boolean;
};

const EMPTY: InstallState = {
  canInstall: false,
  installed: false,
  dismissed: false,
  iosNeedsHomeScreen: false,
};

let deferred: BeforeInstallPromptEvent | null = null;
let snapshot: InstallState = EMPTY;
const listeners = new Set<() => void>();

const read = (key: string): string | null => {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(key);
  } catch {
    // Safari private mode and some webviews throw on storage access. Treat as
    // "nothing stored" so behaviour degrades to per-session rather than throwing.
    return null;
  }
};

const write = (key: string, value: string): void => {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(key, value);
  } catch {
    // Same as read().
  }
};

/** iOS standalone flag is not in lib.dom. */
const isIosStandalone = (): boolean => {
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true;
};

export const isStandaloneDisplay = (): boolean => {
  if (typeof window === 'undefined') return false;
  if (isIosStandalone()) return true;
  try {
    return window.matchMedia?.('(display-mode: standalone)').matches === true;
  } catch {
    return false;
  }
};

/**
 * iPhone/iPad Safari cannot be installed from a button: the install lives behind
 * Share -> Add to Home Screen. Chrome and Firefox on iOS cannot install at all.
 */
export const isIosBrowserTab = (): boolean => {
  if (typeof window === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIos = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document);
  if (!isIos) return false;
  // A non-Safari browser on iOS has no install UI whatsoever.
  return /Safari/.test(ua);
};

const compute = (): InstallState => {
  const installed = isStandaloneDisplay() || read(INSTALLED_KEY) === '1';
  return {
    canInstall: deferred !== null && !installed,
    installed,
    dismissed: read(DISMISSED_KEY) === '1',
    iosNeedsHomeScreen: !installed && isIosBrowserTab() && !isStandaloneDisplay(),
  };
};

const emit = (): void => {
  const next = compute();
  const unchanged =
    next.canInstall === snapshot.canInstall &&
    next.installed === snapshot.installed &&
    next.dismissed === snapshot.dismissed &&
    next.iosNeedsHomeScreen === snapshot.iosNeedsHomeScreen;
  snapshot = next;
  if (unchanged) return;
  for (const listener of listeners) listener();
};

export const getInstallSnapshot = (): InstallState => snapshot;

export const subscribeInstall = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * Attach the window listeners. Idempotent and safe to call from an effect: it
 * returns a detach function, and the second caller does not double-bind.
 */
let attached = 0;
export const attachInstallListeners = (): (() => void) => {
  if (typeof window === 'undefined') return () => undefined;
  attached += 1;
  if (attached === 1) {
    snapshot = compute();
    const onPrompt = (event: Event): void => {
      // Suppress Chromium's mini-infobar on every event, even when the popup is
      // suppressed: otherwise the browser UI and our own offer both appear.
      event.preventDefault();
      deferred = event as BeforeInstallPromptEvent;
      emit();
    };
    const onInstalled = (): void => {
      write(INSTALLED_KEY, '1');
      deferred = null;
      emit();
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    cleanup.current = () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }
  return () => {
    attached = Math.max(0, attached - 1);
    if (attached === 0) cleanup.current?.();
  };
};
const cleanup: { current: (() => void) | null } = { current: null };

/** Has the popup already been offered this session? */
export const wasPromptShownThisSession = (): boolean => {
  try {
    if (typeof window === 'undefined') return false;
    return window.sessionStorage.getItem(SHOWN_KEY) === PROMPT_VERSION;
  } catch {
    return false;
  }
};

export const markPromptShownThisSession = (): void => {
  try {
    if (typeof window === 'undefined') return;
    window.sessionStorage.setItem(SHOWN_KEY, PROMPT_VERSION);
  } catch {
    // Same as read().
  }
};

/**
 * Show the native install sheet. Returns what the person chose, or
 * 'unavailable' when the browser never gave us an event (or the sheet was already
 * consumed - `prompt()` is one-shot per event by spec).
 */
export const promptInstall = async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
  const event = deferred;
  if (event === null) return 'unavailable';
  // One shot: clear before awaiting, so a double click cannot call it twice.
  deferred = null;
  try {
    await event.prompt();
  } catch {
    // A throw means this event is dead. Do not restore it: the browser will
    // re-emit on the next qualifying load and the button keeps working then.
    emit();
    return 'unavailable';
  }
  // Samsung Internet resolves prompt() but never settles userChoice. The sheet is
  // already on screen, so give the browser a fixed window and then stop waiting
  // (same 8s budget the toast used).
  const choice = await Promise.race([
    event.userChoice.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
  ]);
  if (choice?.outcome === 'accepted') {
    write(INSTALLED_KEY, '1');
    emit();
    return 'accepted';
  }
  emit();
  // A null choice (the timeout) is not a refusal, but it is also not an install;
  // report it as 'dismissed' so callers say nothing rather than claim success.
  return 'dismissed';
};

/** The person said "Not now": stop the popup for good, keep the settings button. */
export const dismissInstallPrompt = (): void => {
  write(DISMISSED_KEY, '1');
  emit();
};

/** Tests only: forget the captured event and the module-level counters. */
export const resetInstallStoreForTests = (): void => {
  deferred = null;
  snapshot = EMPTY;
  attached = 0;
  cleanup.current?.();
  cleanup.current = null;
  listeners.clear();
};
