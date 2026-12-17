// Auto-import fake-indexeddb for all Vitest test files in apps/web.
// Required because the offline-store (consumed via `@shadhil/offline-store`)
// uses IndexedDB and the test environment is jsdom (no real IDB).
import 'fake-indexeddb/auto';

// jsdom in this workspace exposes `window.sessionStorage` but NOT
// `window.localStorage`: Node's built-in localStorage shadows jsdom's and
// refuses to operate without `--localstorage-file`, so the property is
// undefined and any `localStorage.getItem(...)` in component code throws
// inside its try/catch (silently disabling the feature under test).
//
// Polyfill it for every test file rather than per-file, so tests that exercise
// durable-latch logic (install-prompt, push-enable-prompt) do not each have to
// re-declare a stub. In-memory, reset automatically because each test file gets
// a fresh jsdom environment.
if (typeof window !== 'undefined' && !window.localStorage) {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      get length(): number {
        return store.size;
      },
      clear: (): void => store.clear(),
      getItem: (key: string): string | null => store.get(key) ?? null,
      key: (index: number): string | null => Array.from(store.keys())[index] ?? null,
      removeItem: (key: string): void => {
        store.delete(key);
      },
      setItem: (key: string, value: string): void => {
        store.set(key, String(value));
      },
    } satisfies Storage,
  });
}

// jsdom implements no `window.matchMedia`. Any component that reads a media
// query - `@paalstack/react-hooks`'s useMediaQuery (the Lead Inbox's
// date-range calendar sizes itself to one month on a phone) and the app
// shell's desktop check - throws `window.matchMedia is not a function` inside
// a passive effect the moment it mounts, which fails the test file with a
// stack trace pointing at the hook rather than at the missing stub.
//
// A plain unbound stub reports "does not match" for every query, so a test
// sees the mobile branch unless it overrides this itself. Real browsers all
// implement the API; this is a test-environment gap only.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) satisfies MediaQueryList,
  });
}
