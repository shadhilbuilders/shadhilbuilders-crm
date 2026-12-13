// Settings page (`/[orgSlug]/settings`) - the org-scoped page available to
// every authenticated role (2026-09-18).
//
// What this pins, and why each one is a REAL contract rather than coverage
// theatre:
//
//   1. EVERY role reaches it. The page sits outside /admin on purpose; if
//      someone "helpfully" moves it under the admin namespace, staff lose
//      access. Asserted with a TELECALLER user (the lowest-privilege role).
//   2. The name field posts to the SELF endpoint and then refetches the
//      session. Without the refetch the sidebar keeps the stale name - that
//      was the specific bug this wiring exists to prevent.
//   3. Honest state: the fields the owner RULED read-only (email, org name,
//      org slug) render read-only rather than as editable-looking inputs.
//   4. No fake notification controls. Quiet hours / per-trigger toggles are
//      deferred to v1.1 and have no backend, so the section must explain the
//      real behaviour and must NOT render dead switches.
//   5. Push state is reported truthfully per branch (unsupported / blocked /
//      enabled / available) - the Enable button only appears where it can work.
//
// The page lives outside the provider tree in this harness, so the library's
// theme hook is stubbed (the same reason theme-toggle exports its pure button).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  useSessionUser: vi.fn(),
  useUpdateProfile: vi.fn(),
  useUser: vi.fn(),
  mutate: vi.fn(),
  usePushSubscription: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  reRegister: vi.fn(),
  useProjects: vi.fn(),
  api: vi.fn(),
  setTheme: vi.fn(),
}));

vi.mock('@/lib/session', () => ({
  useSessionUser: mocks.useSessionUser,
}));

vi.mock('@/hooks/queries/users', () => ({
  useUpdateProfile: mocks.useUpdateProfile,
  // 2026-11-18: the profile section reads the caller's own row for the phone
  // (the session deliberately carries no PII). Default: a staff user with no
  // number, which is the shape every existing assertion expects.
  useUser: mocks.useUser,
}));

vi.mock('@/hooks/use-push-subscription', () => ({
  usePushSubscription: mocks.usePushSubscription,
}));

vi.mock('@/hooks/queries', () => ({
  useProjects: mocks.useProjects,
  pickDefaultProject: (projects: Array<{ slug: string; createdAt?: string }>) =>
    projects.length > 0 ? projects[0] : null,
}));

vi.mock('@/apis/client', () => ({
  api: mocks.api,
}));

vi.mock('@/lib/tenant-context', () => ({
  useOrgSlug: () => 'shadhil-builders',
  useOrg: () => ({ id: 'org-1', slug: 'shadhil-builders', name: 'Shadhil Builders' }),
  // PageHeader resolves the "Work" breadcrumb link from these (2026-12-13).
  useProjectSlug: () => null,
}));

// Partial mock: keep the real component exports (Card, Form, Input, ...) and
// stub ONLY the theme hook, which needs a provider this harness does not mount.
vi.mock('@paalstack/react-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@paalstack/react-ui')>();
  return {
    ...actual,
    useNextTheme: () => ({ resolvedTheme: 'light', setTheme: mocks.setTheme }),
  };
});

import SettingsPage from './page';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<SettingsPage />);
  });
}

async function unmount(): Promise<void> {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
}

function setNativeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Submit the form the phone field belongs to, the way Save does. */
async function submitProfileForm(phone: HTMLInputElement): Promise<void> {
  const form = phone.closest('form');
  if (form === null) throw new Error('the phone field is not inside the profile form');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

const telecaller = {
  id: 'tc-1',
  name: 'Priya Sharma',
  email: 'priya@shadhilbuilders.in',
  role: 'TELECALLER',
  teamId: 'team-a',
  organizationId: 'org-1',
};

/** The push hook's "not yet enabled, but it could be" state. */
const pushAvailable = {
  checked: true,
  isSupported: true,
  isSubscribed: false,
  permission: 'default',
  enablePush: mocks.enablePush,
  // T-PUSH-TOGGLE (2026-12-12): the same control turns push off, so every
  // fixture that reaches for the hook has to carry the pair.
  disablePush: mocks.disablePush,
  reRegister: mocks.reRegister,
};

beforeEach(() => {
  mocks.useSessionUser.mockReturnValue({
    user: telecaller,
    isPending: false,
    error: null,
    refetchSession: vi.fn().mockResolvedValue(undefined),
  });
  mocks.useUpdateProfile.mockReturnValue({
    mutate: mocks.mutate,
    isPending: false,
  });
  // 2026-11-18: the profile section reads the caller's own row for the phone.
  // A staff user with no number is the neutral default for the existing
  // assertions (they are about name/email/org/notifications, not phone).
  mocks.useUser.mockReturnValue({
    data: {
      id: 'user-1',
      email: 'telecaller@x',
      name: 'Tele Caller',
      role: 'TELECALLER',
      phone: null,
      phoneSource: 'USER',
      teamId: 'team-1',
      teamName: 'Team One',
      manager: null,
      projects: [],
    },
    isLoading: false,
    isPending: false,
  });
  mocks.usePushSubscription.mockReturnValue(pushAvailable);
  mocks.useProjects.mockReturnValue({
    data: [{ id: 'proj-1', slug: 'metro-heights' }],
  });
  mocks.api.mockResolvedValue({ ok: true, mustChangePassword: false });
});

afterEach(async () => {
  await unmount();
  vi.clearAllMocks();
});

describe('SettingsPage - access', () => {
  it('renders for a TELECALLER (the page is deliberately outside /admin)', async () => {
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('Settings');
    expect(text).toContain('Profile');
    expect(text).toContain('Password');
    expect(text).toContain('Notifications');
    expect(text).toContain('Organization');
    expect(text).toContain('Appearance');
    expect(text).not.toContain('Not authorized');
  });

  it('shows a skeleton (not a half-filled page) while the session resolves', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: null,
      isPending: true,
      error: null,
      refetchSession: vi.fn(),
    });
    await mount();
    expect(document.body.textContent ?? '').not.toContain('Organization');
  });

  it('offers a way back to sign-in when the session is gone', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: null,
      isPending: false,
      error: null,
      refetchSession: vi.fn(),
    });
    await mount();
    expect(document.body.textContent ?? '').toContain('Session expired');
  });
});

describe('SettingsPage - profile', () => {
  it('reports the phone error INLINE on submit, not as a toast or a 400', async () => {
    await mount();
    const phone = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-phone"]')!;

    // 4 national digits is unambiguously mid-typing: the field reports the
    // canonical digits it would send (91 + what was typed), which is below the
    // 7-digit shape floor every country shares.
    await act(async () => {
      setNativeValue(phone, '9876');
    });
    await submitProfileForm(phone);

    const inlineError = document.querySelector('[data-qa="form-error-message-phone"]');
    expect(inlineError?.textContent).toContain('Enter a valid phone number');
    // The field is marked invalid for assistive tech, not just coloured.
    expect(phone.getAttribute('aria-invalid')).toBe('true');
    // The resolver stopped the submit before the API. That is the difference
    // between an inline error and the 400 this test exists to prevent.
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('refuses a number that is not a mobile in the selected country, INLINE', async () => {
    await mount();
    const phone = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-phone"]')!;

    // Ten digits, so the SHAPE rule is happy - only the country rule can see
    // that this is not an Indian mobile. Before 2026-11-27 it reached the API
    // and the refusal came back as a toast.
    await act(async () => {
      setNativeValue(phone, '1234567890');
    });
    await submitProfileForm(phone);

    const inlineError = document.querySelector('[data-qa="form-error-message-phone"]');
    expect(inlineError?.textContent ?? '').toContain(
      'That is not a valid mobile number for India (10 digits)',
    );
    expect(phone.getAttribute('aria-invalid')).toBe('true');
    // The refused submit leaves the cursor on the field that has to be fixed.
    expect(document.activeElement).toBe(phone);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('shows a SERVER phone refusal inline as well as in the toast', async () => {
    // Duplicates are the one phone failure only the server can decide. It goes
    // under the field (with focus) AND into the toast (2026-11-27).
    mocks.mutate.mockImplementationOnce(
      (_values: unknown, options: { onError?: (error: Error) => void } | undefined): void => {
        options?.onError?.(
          new Error(
            'A user with this phone number already exists in your organization. Use a different number.',
          ),
        );
      },
    );
    await mount();
    const phone = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-phone"]')!;

    await act(async () => {
      setNativeValue(phone, '9876543210');
    });
    await submitProfileForm(phone);

    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    const inlineError = document.querySelector('[data-qa="form-error-message-phone"]');
    expect(inlineError?.textContent ?? '').toContain('already exists');
    expect(document.activeElement).toBe(phone);
  });

  it('paints nothing red before the first submit', async () => {
    await mount();
    const phone = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-phone"]')!;

    await act(async () => {
      setNativeValue(phone, '9876');
    });
    // Leaving a half-typed number must NOT report, which is the whole
    // difference between `onSubmit` and `onTouched`. This is the assertion that
    // fails if anyone puts `onTouched` back.
    await act(async () => {
      phone.focus();
      phone.blur();
    });

    expect(document.querySelector('[data-qa="form-error-message-phone"]')).toBeNull();
    expect(phone.getAttribute('aria-invalid')).not.toBe('true');
  });

  it('clears the inline phone error once the number becomes valid', async () => {
    await mount();
    const phone = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-phone"]')!;

    await act(async () => {
      setNativeValue(phone, '9876');
    });
    await submitProfileForm(phone);
    expect(document.querySelector('[data-qa="form-error-message-phone"]')).not.toBeNull();

    await act(async () => {
      setNativeValue(phone, '9876543201');
    });
    // reValidateMode is onChange by default: after the failed attempt, a valid
    // value drops the message without another submit.
    expect(document.querySelector('[data-qa="form-error-message-phone"]')).toBeNull();
    expect(phone.getAttribute('aria-invalid')).not.toBe('true');
  });

  it('accepts a blank phone (clearing it is a supported action)', async () => {
    await mount();
    const phone = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-phone"]')!;
    await act(async () => {
      setNativeValue(phone, '');
    });
    await submitProfileForm(phone);

    expect(document.querySelector('[data-qa="form-error-message-phone"]')).toBeNull();
    // Blank is valid and does reach the API, with `null` as the value that
    // erases the number. Without this the test would pass on a form that
    // simply never submits.
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ phone: null }),
      expect.anything(),
    );
  });

  it('prefills the name and shows the email + user id read-only', async () => {
    await mount();
    const name = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-name"]');
    const email = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-email"]');
    expect(name?.value).toBe('Priya Sharma');
    expect(email?.value).toBe('priya@shadhilbuilders.in');
    // Read-only, not merely styled to look so.
    expect(email?.readOnly).toBe(true);
    expect(email?.hasAttribute('readonly')).toBe(true);
  });

  it('offers an editable email when the stored address is a placeholder', async () => {
    // Staff invited by phone only carry a generated address they never see
    // (2026-11-21). That is the single case where the field stops being
    // read-only, and it needs the current password beside it.
    mocks.useSessionUser.mockReturnValue({
      user: { ...telecaller, email: 'noemail+0123456789abcdef@users.invalid' },
      isPending: false,
      error: null,
      refetchSession: vi.fn().mockResolvedValue(undefined),
    });
    await mount();

    const email = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-email"]');
    expect(email?.readOnly).toBe(false);
    // The synthetic address is never rendered, not even as a value.
    expect(email?.value).toBe('');
    expect(document.body.textContent ?? '').not.toContain('users.invalid');

    const save = (): HTMLButtonElement | null =>
      document.querySelector<HTMLButtonElement>('[data-qa="settings-profile-email-save"]');
    // Nothing typed yet, so the button cannot be pressed.
    expect(save()?.disabled).toBe(true);

    setNativeValue(email!, 'priya@shadhilbuilders.in');
    const passwordWrap = document.querySelector('[data-qa="settings-profile-email-password"]');
    const passwordInput = (
      passwordWrap instanceof HTMLInputElement ? passwordWrap : passwordWrap?.querySelector('input')
    ) as HTMLInputElement | null;
    expect(passwordInput).not.toBeNull();
    setNativeValue(passwordInput!, 'secret123');
    await act(async () => {});

    expect(save()?.disabled).toBe(false);
    await act(async () => {
      save()?.click();
    });

    expect(mocks.mutate).toHaveBeenCalledWith(
      { email: 'priya@shadhilbuilders.in', currentPassword: 'secret123' },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it('posts the name to the SELF endpoint and refetches the session', async () => {
    const refetchSession = vi.fn().mockResolvedValue(undefined);
    mocks.useSessionUser.mockReturnValue({
      user: telecaller,
      isPending: false,
      error: null,
      refetchSession,
    });
    // Drive the mutation's onSuccess the way react-query does.
    mocks.mutate.mockImplementation(
      (vars: { name: string }, opts: { onSuccess?: (r: unknown) => Promise<void> }) => {
        void opts.onSuccess?.({
          id: 'tc-1',
          name: vars.name,
          email: telecaller.email,
          role: 'TELECALLER',
        });
      },
    );

    await mount();
    const input = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-name"]')!;
    await act(async () => {
      setNativeValue(input, 'Priya S.');
    });
    const save = document.querySelector<HTMLButtonElement>('[data-qa="settings-profile-save"]')!;
    await act(async () => {
      save.click();
    });

    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    const [vars] = mocks.mutate.mock.calls[0] as [{ name: string }];
    expect(vars.name).toBe('Priya S.');
    // No id is ever sent - the backend resolves the target from the JWT.
    expect(vars).not.toHaveProperty('id');
    // Without this the sidebar/topbar keep the old name until a hard reload.
    expect(refetchSession).toHaveBeenCalledTimes(1);
  });

  it('does not submit an empty name (the server would 400)', async () => {
    await mount();
    const input = document.querySelector<HTMLInputElement>('[data-qa="settings-profile-name"]')!;
    await act(async () => {
      setNativeValue(input, '   ');
    });
    const save = document.querySelector<HTMLButtonElement>('[data-qa="settings-profile-save"]')!;
    await act(async () => {
      save.click();
    });
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
});

describe('SettingsPage - organization is read-only by ruling', () => {
  it('renders org name, slug and the FRIENDLY role, all read-only', async () => {
    await mount();
    const name = document.querySelector<HTMLInputElement>('[data-qa="settings-org-name"]');
    const slug = document.querySelector<HTMLInputElement>('[data-qa="settings-org-slug"]');
    const role = document.querySelector<HTMLInputElement>('[data-qa="settings-role"]');

    expect(name?.value).toBe('Shadhil Builders');
    expect(slug?.value).toBe('/shadhil-builders');
    // "Telecaller", never the raw enum.
    expect(role?.value).toBe('Telecaller');
    expect(role?.value).not.toBe('TELECALLER');

    for (const field of [name, slug, role]) {
      expect(field?.readOnly).toBe(true);
    }
  });

  it('states why the org identity cannot be edited (no dead save button)', async () => {
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('cannot be edited yet');
    // There is no org-save affordance at all.
    expect(document.querySelector('[data-qa="settings-org-save"]')).toBeNull();
  });
});

describe('SettingsPage - notifications tells the truth', () => {
  it('offers the switch only when push is actually available', async () => {
    await mount();
    const badge = document.querySelector('[data-push-state]');
    expect(badge?.getAttribute('data-push-state')).toBe('available');
    // The control is a switch now, not an Enable button: one affordance for both
    // directions, so nobody has to hunt for a "turn it off" that never existed.
    const toggle = document.querySelector('[data-qa="settings-push-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.hasAttribute('disabled')).toBe(false);
    expect(document.querySelector('[data-qa="settings-push-enable"]')).toBeNull();
  });

  it('reports a browser-level block and withholds Enable (it could not work)', async () => {
    mocks.usePushSubscription.mockReturnValue({
      ...pushAvailable,
      permission: 'denied',
    });
    await mount();
    const badge = document.querySelector('[data-push-state]');
    expect(badge?.getAttribute('data-push-state')).toBe('denied');
    expect(document.body.textContent ?? '').toContain('Blocked in this browser');
    // Still shown, but inert: a denied permission can never be re-prompted from
    // the page, so an operable control would be a promise nobody can keep.
    // Base UI marks it aria-disabled rather than with a native disabled attribute.
    const toggle = document.querySelector('[data-qa="settings-push-toggle"]');
    expect(toggle?.getAttribute('aria-disabled')).toBe('true');
    expect(toggle?.getAttribute('data-disabled')).not.toBeNull();
  });

  it('reports an unsupported browser without offering a broken button', async () => {
    mocks.usePushSubscription.mockReturnValue({
      checked: true,
      isSupported: false,
      isSubscribed: false,
      permission: 'default',
      enablePush: mocks.enablePush,
    });
    await mount();
    const badge = document.querySelector('[data-push-state]');
    expect(badge?.getAttribute('data-push-state')).toBe('unsupported');
    expect(document.querySelector('[data-qa="settings-push-enable"]')).toBeNull();
  });

  it('shows the enabled state once this device is subscribed', async () => {
    mocks.usePushSubscription.mockReturnValue({
      ...pushAvailable,
      isSubscribed: true,
      permission: 'granted',
    });
    await mount();
    const badge = document.querySelector('[data-push-state]');
    expect(badge?.getAttribute('data-push-state')).toBe('subscribed');
    expect(document.body.textContent ?? '').toContain('Enabled on this device');
  });

  it('never claims enabled when the server has no usable record, and offers the repair', async () => {
    // The exact bug seen on a real iPhone: the browser holds a subscription, so
    // the badge said "Enabled on this device", while the server had no row and
    // could deliver nothing - with no way back.
    const reRegister = vi.fn(async () => true);
    mocks.usePushSubscription.mockReturnValue({
      ...pushAvailable,
      isSubscribed: false,
      needsRepair: true,
      permission: 'granted',
      reRegister,
    });

    await mount();

    const badge = document.querySelector('[data-push-state]');
    expect(badge?.getAttribute('data-push-state')).toBe('repair');
    expect(document.body.textContent ?? '').toContain('Needs re-registering');
    expect(document.body.textContent ?? '').not.toContain('Enabled on this device');

    const repairButton = document.querySelector<HTMLButtonElement>(
      '[data-qa="settings-push-reregister"]',
    );
    expect(repairButton).not.toBeNull();
    expect(document.querySelector('[data-qa="settings-push-enable"]')).toBeNull();

    await act(async () => {
      repairButton?.click();
    });
    expect(reRegister).toHaveBeenCalledTimes(1);
  });

  it('turns push off for this device when the switch is flipped off', async () => {
    // T-PUSH-TOGGLE (2026-12-12): the ask was a switch, not an Enable button -
    // "if user doesn't want notification they can simply on/off".
    mocks.usePushSubscription.mockReturnValue({
      ...pushAvailable,
      isSubscribed: true,
      permission: 'granted',
    });
    mocks.disablePush.mockResolvedValue(true);
    await mount();

    const toggle = document.querySelector('[data-qa="settings-push-toggle"]');
    await act(async () => {
      (toggle as HTMLElement).click();
    });

    expect(mocks.disablePush).toHaveBeenCalledTimes(1);
    expect(mocks.enablePush).not.toHaveBeenCalled();
  });

  it('turns push on for this device when the switch is flipped on', async () => {
    mocks.enablePush.mockResolvedValue(true);
    await mount();

    const toggle = document.querySelector('[data-qa="settings-push-toggle"]');
    await act(async () => {
      (toggle as HTMLElement).click();
    });

    expect(mocks.enablePush).toHaveBeenCalledTimes(1);
    expect(mocks.disablePush).not.toHaveBeenCalled();
  });

  it('renders NO quiet-hours / per-trigger switches (v1.1, no backend)', async () => {
    await mount();
    const text = document.body.textContent ?? '';
    // The section names the gap instead of faking a control.
    expect(text).toContain('not available yet');
    // Two switches, both about the person's own comfort: dark mode, and push
    // on/off for this device (owner, 2026-12-12). Nothing per-trigger.
    // Base UI's Switch renders a `<span role="switch">` (verified by dumping the
    // real DOM - it is NOT a `<button>`; aria-label passes through to that span).
    const switches = document.querySelectorAll('[role="switch"]');
    expect(switches).toHaveLength(2);
    const qa = Array.from(switches).map((node) => node.getAttribute('data-qa'));
    // Notifications sits above Appearance in the page order.
    expect(qa).toEqual(['settings-push-toggle', 'settings-dark-mode']);
    expect(switches[1]?.getAttribute('aria-label')).toBe('Dark mode');
  });

  it('links the inbox with a real project slug, not a null segment', async () => {
    await mount();
    const link = document.querySelector<HTMLAnchorElement>(
      '[data-qa="settings-notifications-link"]',
    );
    expect(link?.getAttribute('href')).toBe(
      '/shadhil-builders/projects/metro-heights/notifications',
    );
    expect(link?.getAttribute('href')).not.toContain('null');
  });

  it('withholds the inbox link when there is no project (never a 404 link)', async () => {
    mocks.useProjects.mockReturnValue({ data: [] });
    await mount();
    expect(document.querySelector('[data-qa="settings-notifications-link"]')).toBeNull();
    expect(document.body.textContent ?? '').toContain('Available once a project exists.');
  });
});

describe('SettingsPage - appearance', () => {
  it('reflects the light theme and toggles it through next-themes', async () => {
    await mount();
    // Base UI renders the switch as a `<span role="switch">` with
    // aria-checked + data-qa (verified against the real DOM).
    const toggle = document.querySelector('[data-qa="settings-dark-mode"]');
    expect(toggle?.getAttribute('role')).toBe('switch');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      (toggle as HTMLElement).click();
    });
    expect(mocks.setTheme).toHaveBeenCalledWith('dark');
  });

  it('shows the switch as ON when the theme is already dark', async () => {
    // Re-mock the theme hook for this case (the module mock reads live).
    vi.doMock('@paalstack/react-ui', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@paalstack/react-ui')>();
      return {
        ...actual,
        useNextTheme: () => ({ resolvedTheme: 'dark', setTheme: mocks.setTheme }),
      };
    });
    vi.resetModules();
    const { default: DarkPage } = await import('./page');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<DarkPage />);
    });
    const toggle = document.querySelector('[data-qa="settings-dark-mode"]');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(document.body.textContent ?? '').toContain('On');
  });
});
