'use client';

// Settings - organization-scoped, available to EVERY authenticated role
// (2026-09-18). Route: `/[orgSlug]/settings`.
//
// WHY THIS PAGE EXISTS AT ALL: both user menus have always linked to
// `/settings` (`components/sidebar/nav-user.tsx`, `components/app-header.tsx`)
// and no such route existed, so "Settings" was a 404. It is also the only
// surface where a user can edit their own profile - `PATCH /api/users/:id` is
// the admin route and explicitly refuses self-edits.
//
// DELIBERATELY OUTSIDE /admin: this page is for all five roles. The admin
// namespace gate (`admin/layout.tsx`) would lock out telecallers and execs.
//
// WHAT IS *NOT* HERE, AND WHY (owner rulings 2026-09-18):
//   - Org rename: the Organization table is FORCE RLS with SELECT/INSERT/CRON
//     policies only. There is NO update policy, so a rename would be a silent
//     0-row write. The org section is read-only and says so.
//   - Email editing: this deployment configures no email verification, so a
//     self-edit could move a login to an address nobody has proven they own.
//     Email is displayed read-only and the reason is stated in the UI.
//   - Quiet hours + per-trigger notification toggles: DESIGN.md §12 lists
//     quiet hours as per-user config, but there are no columns and no
//     enforcement anywhere in the backend, and Decision #26 locks per-trigger
//     settings to v1.1. A control that changed nothing would be exactly the
//     fake UI the honest-state contract forbids, so the section explains the
//     real behaviour instead of offering a dead switch.
//
// SECTIONS: Profile (name), Password (existing endpoint), Notifications (this
// device's real push state), Organization (read-only identity), Appearance
// (the same next-themes toggle as the topbar).
import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Form,
  Input,
  Label,
  Separator,
  Switch,
  useNextTheme,
  toast,
  type FormFieldItemType,
} from '@paalstack/react-ui';
import { LuArrowRight, LuExternalLink, LuInfo, LuMoon, LuSun } from '@paalstack/react-icons/lu';

import {
  ChangePasswordFormSchema,
  isPlaceholderEmail,
  type ChangePasswordFormValues,
} from '@shadhil/api-types';

import { api } from '@/apis/client';
import { authClient } from '@/lib/auth-client';
import { pickDefaultProject, useProjects } from '@/hooks/queries';
import { AvatarUpload } from '@/components/shared/AvatarUpload';
import { InstallAppRow } from '@/components/install-app-row';
import { useUpdateProfile, useUser } from '@/hooks/queries/users';
import { usePushSubscription } from '@/hooks/use-push-subscription';
import { needsIosHomeScreenInstall } from '@/lib/push-install-guidance';
import { useSessionUser } from '@/lib/session';
import { useOrg, useOrgSlug } from '@/lib/tenant-context';
import { orgHref, projectHref } from '@/lib/nav';
import { labelFor } from '@/lib/labels';

import { PasswordInput } from '@/components/shared/PasswordInput';
import { IntlPhoneInput } from '@/components/shared/IntlPhoneInput';
import { PageHeader } from '@/components/shared/PageHeader';
import { Skeleton } from '@/components/shared/Skeleton';
import {
  DEFAULT_PHONE_COUNTRY,
  PhoneCountrySchema,
  countryOfStored,
  toPhoneInputValue,
  OptionalPhoneInputSchema,
  phoneFieldErrorFromServer,
  refinePhonePair,
} from '@/lib/phone';
import { focusField } from '@/lib/form-focus';

// ---------------------------------------------------------------------------
// Profile (name) - the client-side contract, derived from the SAME rule the
// server enforces. Mirrors `nameSchema` in @shadhil/api-types (trim, 1..120):
// the server DTO is the wire contract, and this schema exists so the user gets
// an inline message instead of a 400 round-trip.
// ---------------------------------------------------------------------------
const ProfileFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(120, 'Name must be at most 120 characters'),
    // Phone is reshaped from the wire DTO (which accepts `string | null`) for the
    // same reason as the admin dialogs: a text input only produces strings.
    // '' means CLEAR when submitted - see ProfileSection.onSubmit.
    //
    // Validated inline (2026-11-19): this schema used to be a bare
    // `z.string().optional()`, so a half-typed or garbage number was accepted
    // here and only rejected by the API - as a toast, far from the field.
    // `PhoneInputSchema` applies the server's own normalizer without its
    // transform, so the message lands under the input and the rules cannot
    // drift from the endpoint's. OPTIONAL: the profile field may be absent
    // (staff without a number), and blank still means "clear".
    phone: OptionalPhoneInputSchema,
    // The country the number was typed in - it travels with the digits so the
    // server can read a national number instead of guessing one.
    phoneCountry: PhoneCountrySchema.optional(),
  })
  // Country rule (2026-11-27): `PhoneInputSchema` only checks the SHAPE, so a
  // number that is wrong for the country on the trigger used to reach the API
  // and come back as a toast. It now reports under the field.
  .superRefine((values, ctx) => refinePhonePair(values, ctx));
type ProfileFormValues = z.infer<typeof ProfileFormSchema>;

export default function SettingsPage() {
  const orgSlug = useOrgSlug();
  const org = useOrg();
  const { user, isPending: sessionPending, refetchSession } = useSessionUser();
  const passwordForm = useForm<ChangePasswordFormValues>({
    resolver: zodResolver(ChangePasswordFormSchema),
    defaultValues: { oldPassword: '', newPassword: '', confirmPassword: '' },
    mode: 'onSubmit',
  });
  const [mounted, setMounted] = useState(false);

  // better-auth's useSession resolves from the cookie synchronously on the
  // client but reports isPending during SSR. Without this gate the server HTML
  // and the first client paint disagree -> hydration mismatch (the same reason
  // app-header.tsx and change-password/page.tsx gate on `mounted`).
  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted || sessionPending) {
    return (
      <div className="space-y-6">
        <PageHeader title="Settings" breadcrumb={[{ label: 'Settings' }]} />
        <Skeleton variant="overview" className="py-4" />
      </div>
    );
  }

  if (user === null) {
    return (
      <div className="space-y-6">
        <PageHeader title="Settings" breadcrumb={[{ label: 'Settings' }]} />
        <Card>
          <CardHeader>
            <CardTitle>Session expired</CardTitle>
            <CardDescription>
              <Link href="/login" className="underline">
                Sign in again
              </Link>{' '}
              to open your settings.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-qa="settings-page">
      <PageHeader
        title="Settings"
        breadcrumb={[{ label: 'Settings' }]}
        subtitle="Your profile, password, notifications and organization."
      />

      <ProfileSection
        userId={user.id}
        email={user.email}
        initialName={user.name}
        onSaved={async () => {
          // The sidebar and topbar render the display name from the better-auth
          // SESSION, not from the profile row - so the session must be re-read
          // or the shell keeps showing the old name until the next hard load.
          await refetchSession();
        }}
      />

      <PasswordSection form={passwordForm} userId={user.id} />

      <NotificationsSection />

      <OrganizationSection orgName={org?.name ?? null} orgSlug={orgSlug} />

      <AppearanceSection />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

function ProfileSection({
  userId,
  email,
  initialName,
  onSaved,
}: {
  userId: string;
  email: string;
  initialName: string;
  onSaved: () => Promise<void>;
}) {
  const orgSlug = useOrgSlug();
  const updateProfile = useUpdateProfile();
  // The session deliberately does NOT carry a phone: better-auth embeds
  // additionalFields into the JWT, and that token lives 7 days - too long to
  // hold a phone number in a bearer credential (2026-11-18 decision). The
  // number is read from the scoped detail endpoint instead, which every role
  // may call for itself. One cheap query, no new surface, no PII in the token.
  const selfQuery = useUser(userId);
  const selfDetail = selfQuery.data;
  const isCustomer = selfDetail?.role === 'CUSTOMER';
  // A CUSTOMER has no phone of their own; theirs is derived from the lead and
  // is read-only here.
  const initialPhone = selfDetail?.phone ?? '';

  const form = useForm<ProfileFormValues>({
    resolver: zodResolver(ProfileFormSchema),
    defaultValues: { name: initialName, phone: '', phoneCountry: DEFAULT_PHONE_COUNTRY },
    // `onSubmit`, the house rule: the phone rule reports on the first Save and
    // never paints an untouched optional field red. reValidateMode ('onChange',
    // the default) then clears the message as soon as the number parses, so the
    // only change from `onTouched` is WHO reveals the message first.
    mode: 'onSubmit',
  });

  // The session's name arrives after the first render on a cold load, so keep
  // the field in step with it until the user starts typing. `reset` only when
  // the incoming value actually differs, so a re-render never clobbers edits.
  useEffect(() => {
    if (initialName !== form.getValues('name') && !form.formState.isDirty) {
      form.reset({
        name: initialName,
        phone: form.getValues('phone'),
        phoneCountry: form.getValues('phoneCountry'),
      });
    }
  }, [initialName, form]);

  // Same rule for the phone, which arrives from its own query rather than the
  // session. An E164 stored value is shortened to the 10-digit form the input
  // expects - feeding the 12-digit value straight in made the first keystroke
  // truncate it (the Defect 1 bug on the lead dialog).
  useEffect(() => {
    if (form.formState.isDirty) return;
    const next = toPhoneInputValue(initialPhone);
    const nextCountry = countryOfStored(initialPhone) ?? DEFAULT_PHONE_COUNTRY;
    if (next !== form.getValues('phone') || nextCountry !== form.getValues('phoneCountry')) {
      form.reset({
        name: form.getValues('name'),
        phone: next,
        phoneCountry: nextCountry,
      });
    }
  }, [initialPhone, form]);

  function onSubmit(values: ProfileFormValues): void {
    // '' clears the number (the DTO's `null` is what erases it). A CUSTOMER
    // never sends one - the service rejects it, and the field is disabled.
    const phone = isCustomer ? undefined : values.phone ? values.phone : null;
    updateProfile.mutate(
      {
        name: values.name,
        ...(phone === undefined ? {} : { phone }),
        // Only beside a number: a cleared field sends no country.
        ...(phone === undefined || phone === null
          ? {}
          : { phoneCountry: values.phoneCountry ?? DEFAULT_PHONE_COUNTRY }),
      },
      {
        onSuccess: async (saved) => {
          toast.success('Profile updated');
          form.reset(
            {
              name: saved.name,
              phone: toPhoneInputValue(saved.phone),
              phoneCountry: countryOfStored(saved.phone) ?? DEFAULT_PHONE_COUNTRY,
            },
            {
              keepDirty: false,
            },
          );
          await onSaved();
        },
        onError: (err: unknown) => {
          const message = err instanceof Error ? err.message : 'Could not save your profile';
          // A phone the SERVER refused (a duplicate) is shown in BOTH places:
          // under the field, with focus moved there, and in the toast. The
          // inline copy is the one that survives long enough to act on.
          const phoneMessage = phoneFieldErrorFromServer(err);
          if (phoneMessage !== null) {
            form.setError('phone', { message: phoneMessage });
            focusField('phone');
          }
          toast.error(message);
        },
      },
    );
  }

  // --- Email (2026-11-21) -------------------------------------------------
  // A staff member invited with only a phone number carries a generated
  // `noemail+<hex>@users.invalid` address that is never shown. That is the one
  // case where they may set their own address, and it needs the current
  // password because the change repoints their login. Anything else stays a
  // read-only field pointing at an administrator: this deployment has no
  // verification email, so a real-to-real self-service change could hand the
  // account to a mailbox nobody has proven they own.
  const showsPlaceholderEmail = isPlaceholderEmail(email);
  const [newEmail, setNewEmail] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [emailPending, setEmailPending] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const canAddEmail =
    newEmail.trim().length >= 5 &&
    newEmail.includes('@') &&
    emailPassword.length > 0 &&
    !emailPending;

  function onAddEmail(): void {
    if (!canAddEmail) return;
    setEmailError(null);
    setEmailPending(true);
    updateProfile.mutate(
      { email: newEmail.trim(), currentPassword: emailPassword },
      {
        onSuccess: async () => {
          setNewEmail('');
          setEmailPassword('');
          toast.success('Email added. You can now sign in with it.');
          await onSaved();
        },
        onError: (err: unknown) => {
          // Shown inline rather than as a toast: the person needs the message
          // next to the field they have to fix.
          setEmailError(err instanceof Error ? err.message : 'Could not save your email');
        },
        onSettled: () => setEmailPending(false),
      },
    );
  }

  const fields: FormFieldItemType<ProfileFormValues>[] = [
    {
      type: 'input',
      name: 'name',
      label: 'Full name',
      required: true,
      placeholder: 'Your name',
      inputProps: {
        maxLength: 120,
        autoComplete: 'name',
        'data-qa': 'settings-profile-name',
      },
    },
    {
      type: 'custom',
      name: 'phone',
      label: 'Phone',
      description: isCustomer
        ? 'This is the number on your booking record. Contact the project office to change it.'
        : 'Optional. Clear the field to remove it.',
      render: ({ field, fieldState }) => (
        <IntlPhoneInput
          aria-invalid={fieldState.invalid}
          id={field.name}
          name={field.name}
          value={field.value ?? ''}
          onBlur={field.onBlur}
          disabled={isCustomer}
          defaultCountry={DEFAULT_PHONE_COUNTRY}
          onChange={(digits, country) => {
            field.onChange(digits);
            form.setValue('phoneCountry', country ?? DEFAULT_PHONE_COUNTRY);
          }}
          placeholder={isCustomer ? '-' : '9876543210'}
          data-qa="settings-profile-phone"
        />
      ),
    },
  ];

  return (
    <Card data-qa="settings-profile">
      <CardHeader>
        <CardTitle>Profile</CardTitle>
        <CardDescription>
          How your name appears to teammates in the sidebar, chat mentions and notifications.
          {showsPlaceholderEmail
            ? ' Add an email address to sign in with it as well as your phone number.'
            : ' Your email address is managed by an administrator.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4 space-y-4">
        {/* Photo (2026-11-24). Sits above the fields because it is the one
            thing on this card that is not text: a person updates their face far
            more often than they change their name. The row is shared by every
            role - a buyer's account has a face too. */}
        <AvatarUpload
          name={initialName}
          imageUrl={selfDetail?.imageUrl ?? null}
          onSaved={onSaved}
        />

        <Separator />

        <Form
          form={form}
          onSubmit={onSubmit}
          // The phone is a custom item, so the Form's own focus cannot reach it
          // (verified: it does focus every declarative field). Nudge it only
          // when the phone is what failed.
          //
          // The guard reads the callback's `errors` argument, not
          // `form.formState.errors`: inside this callback the proxied formState
          // has not been committed yet and reads empty, so the check silently
          // never fired (found by asserting focus, 2026-11-27).
          onSubmitError={(errors) => {
            if (errors.phone) focusField('phone');
          }}
          fields={fields}
          submitText={updateProfile.isPending ? 'Saving...' : 'Save name'}
          submitButtonProps={{
            type: 'submit',
            disabled: updateProfile.isPending,
            'data-qa': 'settings-profile-save',
          }}
          // Single-field form: a reset button would only discard an edit.
          hideResetButton
        />

        <Separator />

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2">
            {showsPlaceholderEmail ? (
              <>
                <Label htmlFor="settings-profile-email">Email</Label>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input
                    id="settings-profile-email"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    value={newEmail}
                    onChange={(event) => setNewEmail(event.target.value)}
                    disabled={emailPending}
                    aria-describedby="settings-profile-email-help"
                    className="min-h-11"
                    data-qa="settings-profile-email"
                  />
                  <PasswordInput
                    value={emailPassword}
                    onChange={(event) => setEmailPassword(event.target.value)}
                    placeholder="Current password"
                    autoComplete="current-password"
                    disabled={emailPending}
                    aria-label="Current password"
                    className="min-h-11 w-full"
                    data-qa="settings-profile-email-password"
                  />
                </div>
                {emailError !== null ? (
                  <p className="text-destructive text-xs" data-qa="settings-profile-email-error">
                    {emailError}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    onClick={onAddEmail}
                    disabled={!canAddEmail}
                    isLoading={emailPending}
                    loadingText="Adding..."
                    data-qa="settings-profile-email-save"
                  >
                    Add email
                  </Button>
                  <span className="text-muted-foreground text-xs">
                    Until then, sign in with your phone number and password.
                  </span>
                </div>
              </>
            ) : (
              <>
                <Label htmlFor="settings-profile-email">Email</Label>
                <Input
                  id="settings-profile-email"
                  value={email}
                  readOnly
                  aria-describedby="settings-profile-email-help"
                  className="min-h-11"
                  data-qa="settings-profile-email"
                />
              </>
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="settings-profile-userid">User ID</Label>
            <Input
              id="settings-profile-userid"
              value={userId}
              readOnly
              className="min-h-11 font-mono text-xs"
              data-qa="settings-profile-userid"
            />
          </div>
        </div>
        <p
          id="settings-profile-email-help"
          className="text-muted-foreground flex items-start gap-1.5 text-xs"
        >
          <LuInfo className="size-3.5 shrink-0" aria-hidden />
          <span>
            {showsPlaceholderEmail ? (
              <>
                Adding an email means you can sign in with either your phone number or this address.
                We do not send email yet, so there is nothing to confirm.
              </>
            ) : (
              <>
                Email changes need an administrator because this deployment has no
                email-verification step - a self-service change could move your login to an address
                nobody has proven they own.
              </>
            )}
            {orgSlug !== null ? (
              <>
                {' '}
                <Link
                  href={orgHref(orgSlug, '/admin/users')}
                  className="inline-flex items-center gap-1 underline"
                >
                  Admin <LuArrowRight className="size-3.5" aria-hidden /> Users
                </Link>
              </>
            ) : null}
          </span>
        </p>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Password - reuses the existing self-service endpoint. The form contract and
// the server rules are the same schemas the /change-password page uses, so the
// two surfaces cannot drift.
// ---------------------------------------------------------------------------

function PasswordSection({
  form,
  userId,
}: {
  form: ReturnType<typeof useForm<ChangePasswordFormValues>>;
  userId: string;
}) {
  const [pending, setPending] = useState(false);

  function onSubmit(values: ChangePasswordFormValues): void {
    setPending(true);
    void api<{ ok: true; mustChangePassword: false }>(`/users/${userId}/change-password`, {
      method: 'POST',
      json: { oldPassword: values.oldPassword, newPassword: values.newPassword },
    }).then(
      async () => {
        form.reset();
        toast.success('Password changed. Please sign in again with your new password.');
        // The new password is only valid on a FRESH session: the old
        // better-auth session cookie on this device still works (changing
        // the credential Account row doesn't revoke it), so a user who
        // stayed "signed in" here would never notice a typo'd new password
        // until they signed out some other way. Force it now instead -
        // sign out, then hard-navigate to /login (not router.replace/push:
        // same reasoning as useSignOut in lib/auth-actions.ts - a client
        // transition can resurrect the cached, still-authenticated app
        // shell instead of re-requesting with the now-cleared cookie).
        await authClient.signOut();
        window.location.assign('/login');
      },
      (err: unknown) => {
        setPending(false);
        toast.error(err instanceof Error ? err.message : 'Password change failed');
      },
    );
  }

  return (
    <Card data-qa="settings-password">
      <CardHeader>
        <CardTitle>Password</CardTitle>
        <CardDescription>
          Change the password you sign in with. You will be signed out and need to log in again with
          your new password.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4">
        <Form
          form={form}
          onSubmit={onSubmit}
          submitText={pending ? 'Changing...' : 'Change password'}
          submitButtonProps={{
            type: 'submit',
            disabled: pending,
            'data-qa': 'settings-password-save',
          }}
          resetText="Clear"
          resetButtonProps={{ onClick: () => form.reset() }}
          fields={[
            {
              type: 'custom',
              name: 'oldPassword',
              label: 'Current password',
              required: true,
              render: ({ field }) => (
                <PasswordInput
                  {...field}
                  autoComplete="current-password"
                  maxLength={200}
                  placeholder="Current password"
                  className="min-h-11 w-full text-sm"
                  data-qa="settings-password-old"
                />
              ),
            },
            {
              type: 'custom',
              name: 'newPassword',
              label: 'New password',
              required: true,
              render: ({ field }) => (
                <PasswordInput
                  {...field}
                  autoComplete="new-password"
                  placeholder="At least 8 characters"
                  maxLength={200}
                  className="min-h-11 w-full text-sm"
                  data-qa="settings-password-new"
                />
              ),
            },
            {
              type: 'custom',
              name: 'confirmPassword',
              label: 'Confirm new password',
              required: true,
              render: ({ field }) => (
                <PasswordInput
                  {...field}
                  autoComplete="new-password"
                  maxLength={200}
                  placeholder="Confirm new password"
                  className="min-h-11 w-full text-sm"
                  data-qa="settings-password-confirm"
                />
              ),
            },
          ]}
        />
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Notifications - reports THIS DEVICE's real push state from the same hook the
// shell's enable-prompt uses. No per-trigger switches: they are v1.1 by
// Decision #26, and the backend has no column for them, so a toggle here would
// change nothing.
// ---------------------------------------------------------------------------

function NotificationsSection() {
  const orgSlug = useOrgSlug();
  const { data: projects } = useProjects();
  const push = usePushSubscription();
  const [pending, setPending] = useState(false);
  // The inbox is a PROJECT surface (`/[orgSlug]/projects/[projectSlug]/...`), so
  // the link needs a real project slug. Use the same default-project rule the
  // rest of the app uses; with no projects the button is withheld rather than
  // pointed at a URL that would 404.
  const defaultProjectSlug = pickDefaultProject(projects ?? [])?.slug ?? null;

  const state = (() => {
    if (!push.checked) return { tone: 'muted' as const, label: 'Checking...' };
    if (!push.isSupported)
      return needsIosHomeScreenInstall()
        ? { tone: 'warn' as const, label: 'Needs Home Screen install' }
        : { tone: 'muted' as const, label: 'Not supported here' };
    // The browser holds a subscription the server cannot deliver to. Saying
    // "Enabled" here was the lie: nothing arrives and there is no way back.
    if (push.needsRepair) return { tone: 'warn' as const, label: 'Needs re-registering' };
    if (push.isSubscribed) return { tone: 'ok' as const, label: 'Enabled on this device' };
    if (push.permission === 'denied')
      return { tone: 'warn' as const, label: 'Blocked in this browser' };
    return { tone: 'muted' as const, label: 'Not enabled on this device' };
  })();
  // iPhone/iPad in a browser tab: the push API does not exist there, so the fix
  // is installing to the Home Screen, not a browser setting. Without this the
  // page told the user the browser "cannot receive push notifications", which is
  // wrong and sends them looking for a setting that does not exist.
  const iosInstall = push.checked && needsIosHomeScreenInstall();

  async function enable(): Promise<void> {
    setPending(true);
    const ok = await push.enablePush();
    setPending(false);
    if (ok) toast.success('Push notifications enabled');
    else if (push.permission === 'denied') {
      toast.error(
        'This browser has blocked notifications. Allow them in the site settings (padlock icon in the address bar), then try again.',
      );
    } else {
      toast.error('Notifications were not enabled');
    }
  }

  // The repair action: the browser holds a subscription the server cannot use
  // (pruned row, failed registration, or a key rotation). It always re-subscribes
  // from a click, because iOS only allows subscribe() under user activation.
  async function repair(): Promise<void> {
    setPending(true);
    const ok = await push.reRegister();
    setPending(false);
    if (ok) toast.success('Notifications re-registered on this device');
    else if (push.permission === 'denied') {
      toast.error(
        'This browser has blocked notifications. Allow them in the site settings, then try again.',
      );
    } else {
      toast.error('Could not re-register notifications on this device');
    }
  }

  // The on/off switch (owner, 2026-12-12): "if user doesn't want notification they
  // can simply on/off". One control, both directions. OFF is not "ask the browser
  // for a new permission" - it drops this device's subscription and the server's
  // row, so the choice holds across reloads and other tabs.
  async function toggle(next: boolean): Promise<void> {
    if (next) {
      await enable();
      return;
    }
    setPending(true);
    const ok = await push.disablePush();
    setPending(false);
    if (ok) toast.success('Push notifications turned off for this device');
    else toast.error('Could not turn notifications off on this device');
  }

  return (
    <Card data-qa="settings-notifications">
      <CardHeader>
        <CardTitle>Notifications</CardTitle>
        <CardDescription>
          Push alerts for this browser, and where to find everything that was sent to you.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <p className="text-sm font-medium">Push on this device</p>
            <p className="text-muted-foreground text-xs">
              {push.checked && push.permission === 'denied'
                ? 'Blocked at the browser level - enable it in your browser site settings first.'
                : iosInstall
                  ? 'iPhone and iPad only deliver notifications to apps added to the Home Screen. Open this site in Safari, tap Share, choose "Add to Home Screen", then enable notifications there. Needs iOS 16.4 or later.'
                  : push.checked && push.needsRepair
                    ? 'This device is marked as subscribed, but the server has no usable record for it, so alerts cannot arrive. Re-register to fix it.'
                    : push.checked && !push.isSupported
                      ? 'This browser cannot receive push notifications (no service worker or push support).'
                      : 'Alerts are delivered per device - enable them on each browser you use.'}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Badge
              variant={state.tone === 'ok' ? 'default' : 'secondary'}
              data-qa="settings-push-state"
              data-push-state={
                !push.checked
                  ? 'checking'
                  : iosInstall
                    ? 'install-required'
                    : !push.isSupported
                      ? 'unsupported'
                      : push.needsRepair
                        ? 'repair'
                        : push.isSubscribed
                          ? 'subscribed'
                          : push.permission === 'denied'
                            ? 'denied'
                            : 'available'
              }
            >
              {state.label}
            </Badge>
            {push.checked && push.needsRepair && push.permission !== 'denied' ? (
              <Button
                type="button"
                size="sm"
                onClick={() => void repair()}
                disabled={pending}
                data-qa="settings-push-reregister"
              >
                {pending ? 'Re-registering...' : 'Re-register'}
              </Button>
            ) : null}
            {/* One switch for both directions. Unavailable states (no service
                worker, iOS tab, permission denied) keep it off and disabled rather
                than hiding it: the badge beside it says why. */}
            <Switch
              id="settings-push-switch"
              checked={push.isSubscribed}
              disabled={
                !push.checked || !push.isSupported || push.permission === 'denied' || pending
              }
              onCheckedChange={(next) => void toggle(next)}
              aria-label={
                push.isSubscribed ? 'Turn push notifications off' : 'Turn push notifications on'
              }
              data-qa="settings-push-toggle"
            />
          </div>
        </div>

        <Separator />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <p className="text-sm font-medium">Notification inbox</p>
            <p className="text-muted-foreground text-xs">
              Every alert your account received, with unread counts.
            </p>
          </div>
          {defaultProjectSlug !== null ? (
            <Button
              as={Link}
              variant="outline"
              size="sm"
              href={projectHref(orgSlug, defaultProjectSlug, '/notifications')}
              data-qa="settings-notifications-link"
              rightIcon={<LuExternalLink className="size-3.5" aria-hidden />}
            >
              Open inbox
            </Button>
          ) : (
            <p className="text-muted-foreground text-xs">
              {orgSlug === null || projects === undefined
                ? 'Loading...'
                : 'Available once a project exists.'}
            </p>
          )}
        </div>

        <Separator />

        <InstallAppRow />

        <Separator />

        <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
          <LuInfo className="size-3.5 shrink-0" aria-hidden />
          <span>
            Per-alert switches (quiet hours, one toggle per event type) are not available yet. Today
            every alert is sent and you control the noise with the inbox's mark-as-read and dismiss
            actions.
          </span>
        </p>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Organization - READ-ONLY by owner ruling. The Organization row has no RLS
// UPDATE policy, so an edit here could not be enforced by the database; the
// section states the identity and the reason instead of faking a form.
// ---------------------------------------------------------------------------

function OrganizationSection({
  orgName,
  orgSlug,
}: {
  orgName: string | null;
  orgSlug: string | null;
}) {
  const { user } = useSessionUser();

  return (
    <Card data-qa="settings-organization">
      <CardHeader>
        <CardTitle>Organization</CardTitle>
        <CardDescription>
          The workspace your account belongs to. Every lead, project and team you see is scoped to
          it.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="settings-org-name">Name</Label>
            <Input
              id="settings-org-name"
              value={orgName ?? '—'}
              readOnly
              className="min-h-11"
              data-qa="settings-org-name"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="settings-org-slug">Workspace URL</Label>
            <Input
              id="settings-org-slug"
              value={orgSlug !== null ? `/${orgSlug}` : '—'}
              readOnly
              className="min-h-11 font-mono text-xs"
              data-qa="settings-org-slug"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="settings-role">Your role</Label>
            <Input
              id="settings-role"
              value={user !== null ? labelFor('role', user.role) : '—'}
              readOnly
              className="min-h-11"
              data-qa="settings-role"
            />
          </div>
        </div>
        <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
          <LuInfo className="size-3.5 shrink-0" aria-hidden />
          <span>
            Org name and workspace URL are fixed at signup and cannot be edited yet. Roles and
            access are managed by an owner or admin under{' '}
            <span className="inline-flex items-center gap-1">
              {' '}
              Admin <LuArrowRight className="size-3" aria-hidden /> Users
            </span>
            .
          </span>
        </p>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Appearance - the same next-themes setting the topbar toggle drives, surfaced
// here so it is discoverable without hunting for the icon.
// ---------------------------------------------------------------------------

function AppearanceSection() {
  const { resolvedTheme, setTheme } = useNextTheme();
  const { user } = useSessionUser();
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const isDark = mounted && resolvedTheme === 'dark';

  return (
    <Card data-qa="settings-appearance">
      <CardHeader>
        <CardTitle>Appearance</CardTitle>
        <CardDescription>
          Theme for this browser. Stored locally, so it follows this device only.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {isDark ? (
              <LuMoon className="size-4" aria-hidden />
            ) : (
              <LuSun className="size-4" aria-hidden />
            )}
            <div className="space-y-0.5">
              <p className="text-sm font-medium">Dark mode</p>
              <p className="text-muted-foreground text-xs">
                {mounted ? (isDark ? 'On' : 'Off') : 'Loading...'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              id="settings-dark-mode"
              checked={isDark}
              onCheckedChange={(checked) => setTheme(checked ? 'dark' : 'light')}
              disabled={!mounted}
              aria-label="Dark mode"
              data-qa="settings-dark-mode"
            />
            <Label htmlFor="settings-dark-mode">Dark mode</Label>
          </div>
        </div>
        {user !== null ? (
          <p className="text-muted-foreground mt-4 text-xs">
            Signed in as {isPlaceholderEmail(user.email) ? user.name : user.email}.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
