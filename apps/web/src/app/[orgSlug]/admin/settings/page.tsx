'use client';

// /[orgSlug]/admin/settings - ADMIN/OWNER organization settings.
// First setting: how many minutes before a scheduled site visit the reminder
// goes to the exec, lead owner, team manager and org owner (T-VISIT-REMINDER).
//
// Props-API Form + zodResolver. The numeric field is held as a string (same as
// BookingEditDialog) so it can be fully cleared; converted to a number on submit.

import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { useEffect, useRef, useState } from 'react';

import { cn } from '@paalstack/react-ui/lib';

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Form,
  Input,
  Label,
  NumberInput,
  Switch,
  toast,
  type FormFieldItemType,
} from '@paalstack/react-ui';
import {
  telephonySettingsError,
  VISIT_REMINDER_MAX_MINUTES,
  VISIT_REMINDER_MIN_MINUTES,
  type OrganizationSettings,
} from '@shadhil/api-types';

import { PageHeader } from '@/components/shared/PageHeader';
import { Skeleton } from '@/components/shared/Skeleton';
import { useOrgSettings, useUpdateOrgSettings } from '@/hooks/queries/org-settings';
import {
  useSetTelephonyDuty,
  useLookupSeatAgentId,
  useTelephonyDuty,
} from '@/hooks/queries/telephony';
import { useUsers } from '@/hooks/queries/users';
import { formatMarkedAt } from '@/lib/marked-at';

const FORM_ID = 'org-settings-form';

const RANGE_MESSAGE = `Enter a whole number between ${VISIT_REMINDER_MIN_MINUTES} and ${VISIT_REMINDER_MAX_MINUTES}.`;

// The field is held as a STRING so the user can clear it and retype from
// scratch. (The library's `type: 'number'` field writes `undefined` on clear,
// and react-hook-form then snaps back to the default value.) Same bounds as the
// shared OrganizationSettingsSchema; the server stays the source of truth and
// the value is converted to a number on submit.
const OrgSettingsFormSchema = z.object({
  visitReminderLeadMinutes: z
    .string()
    .trim()
    .min(1, 'Lead time is required')
    .refine(
      (v) => {
        const n = Number(v);
        return (
          Number.isInteger(n) && n >= VISIT_REMINDER_MIN_MINUTES && n <= VISIT_REMINDER_MAX_MINUTES
        );
      },
      { message: RANGE_MESSAGE },
    ),
});

type FormValues = z.infer<typeof OrgSettingsFormSchema>;

const toFormValues = (s: OrganizationSettings): FormValues => ({
  visitReminderLeadMinutes: String(s.visitReminderLeadMinutes),
});

function OrgSettingsForm({ initial }: { initial: OrganizationSettings }) {
  const update = useUpdateOrgSettings();
  const form = useForm<FormValues>({
    resolver: zodResolver(OrgSettingsFormSchema),
    defaultValues: toFormValues(initial),
    mode: 'onSubmit',
  });

  // No effect re-syncing from the query: this form mounts only once the data
  // has loaded, and a successful save resets it. Re-syncing would fight a user
  // who clears the field to type a fresh value.

  function onSubmit(values: FormValues): void {
    update.mutate(
      { visitReminderLeadMinutes: Number(values.visitReminderLeadMinutes) },
      {
        onSuccess: (saved) => {
          toast.success('Settings saved');
          form.reset(toFormValues(saved));
        },
        onError: (err: unknown) => {
          toast.error(err instanceof Error ? err.message : 'Could not save settings');
        },
      },
    );
  }

  const fields: FormFieldItemType<FormValues>[] = [
    {
      // `custom` so we own onChange: the Form's built-in `number` type writes
      // `undefined` on clear and RHF then restores the default value.
      type: 'custom',
      name: 'visitReminderLeadMinutes',
      label: 'Visit reminder lead time (minutes)',
      required: true,
      description: `The exec, lead owner, team manager and organization owner are reminded this long before a scheduled visit. Allowed: ${VISIT_REMINDER_MIN_MINUTES}-${VISIT_REMINDER_MAX_MINUTES}.`,
      render: ({ field }) => (
        <NumberInput
          {...field}
          onValueChange={field.onChange}
          isPositiveInteger
          positiveIntegerStartsWithZero
          placeholder={String(VISIT_REMINDER_MIN_MINUTES)}
          min={VISIT_REMINDER_MIN_MINUTES}
          max={VISIT_REMINDER_MAX_MINUTES}
          step={1}
          inputMode="numeric"
          data-qa="visit-reminder-minutes"
          className="w-full max-w-sm"
        />
      ),
    },
  ];

  return (
    <Card data-qa="org-settings-visit-reminder">
      <CardHeader>
        <CardTitle>Visit reminders</CardTitle>
        <CardDescription>
          How early staff are notified before a scheduled site visit.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4">
        <Form
          id={FORM_ID}
          form={form}
          onSubmit={onSubmit}
          fields={fields}
          submitText={update.isPending ? 'Saving...' : 'Save'}
          submitButtonProps={{
            type: 'submit',
            disabled: update.isPending,
            isLoading: update.isPending,
            'data-qa': 'visit-reminder-save',
          }}
          hideResetButton
        />
      </CardContent>
    </Card>
  );
}

/**
 * Telephony setup: the one number every telecaller dials from, and the number a
 * customer's call-back lands on.
 *
 * Deliberately NOT a `<Form>`: two controls with one commit button and a rule
 * that spans both (switching it on without a number is the trap this must
 * refuse) do not fit the field-per-input shape. The DID is validated with the
 * same schema the server enforces, so the message under the field is the
 * server's sentence, not a second paraphrase of it.
 */
function TelephonyCard({ initial }: { initial: OrganizationSettings }) {
  const update = useUpdateOrgSettings();
  const [enabled, setEnabled] = useState(initial.telephonyEnabled);
  const [did, setDid] = useState(initial.telephonyDid ?? '');
  // T-FREJUN-ROTA (2026-12-12): one FreJun account serves the whole office, and
  // calls ring in that account's web app. These two fields are how the account
  // is named; who holds it today is the card below.
  const [seatAgentId, setSeatAgentId] = useState(initial.telephonySeatAgentId ?? '');
  const [seatEmail, setSeatEmail] = useState(initial.telephonySeatEmail ?? '');
  const [error, setError] = useState<string | null>(null);
  // What the last "Look up" said. Its own line of state so the field's own
  // validation error and a vendor answer can never overwrite each other.
  const lookup = useLookupSeatAgentId();
  const [lookupNote, setLookupNote] = useState<{
    found: boolean;
    text: string;
  } | null>(null);

  function lookUpAgentId(): void {
    const email = seatEmail.trim();
    if (email === '') return;
    setLookupNote(null);
    lookup.mutate(email, {
      onSuccess: (result) => {
        if (result.found) {
          // Fill it in rather than just showing it: the point is that nobody
          // has to retype a vendor id.
          setSeatAgentId(result.userId);
          setLookupNote({
            found: true,
            text: `FreJun account ${result.name} (${result.email}). The id is filled in.`,
          });
          return;
        }
        setLookupNote({ found: false, text: result.message });
      },
      onError: (cause) => {
        setLookupNote({
          found: false,
          text: cause instanceof Error ? cause.message : 'Could not reach FreJun',
        });
      },
    });
  }

  const savedDid = initial.telephonyDid ?? '';
  const dirty =
    enabled !== initial.telephonyEnabled ||
    did.trim() !== savedDid.trim() ||
    seatAgentId.trim() !== (initial.telephonySeatAgentId ?? '').trim() ||
    seatEmail.trim() !== (initial.telephonySeatEmail ?? '').trim();

  // Re-seed from the server when the SAVED values change: a settings read that
  // lands after this card mounted, another tab saving, or this card's own save
  // response. Skipped while the form is dirty, so a background refetch can never
  // wipe half-typed input - which is also why the DID field looked empty when the
  // numbers arrived a beat after the first paint (owner report, 2026-12-12).
  const savedSnapshot = [
    initial.telephonyEnabled,
    savedDid,
    initial.telephonySeatAgentId ?? '',
    initial.telephonySeatEmail ?? '',
  ].join('|');
  const lastSeeded = useRef(savedSnapshot);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (lastSeeded.current === savedSnapshot) return;
    lastSeeded.current = savedSnapshot;
    if (dirtyRef.current) return;
    setEnabled(initial.telephonyEnabled);
    setDid(savedDid);
    setSeatAgentId(initial.telephonySeatAgentId ?? '');
    setSeatEmail(initial.telephonySeatEmail ?? '');
  }, [
    savedSnapshot,
    initial.telephonyEnabled,
    savedDid,
    initial.telephonySeatAgentId,
    initial.telephonySeatEmail,
  ]);

  function save(): void {
    const nextDid = did.trim() === '' ? null : did.trim();
    const invalid = telephonySettingsError({ enabled, did: did.trim() });
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    update.mutate(
      {
        telephonyEnabled: enabled,
        telephonyDid: nextDid,
        telephonySeatAgentId: seatAgentId.trim() === '' ? null : seatAgentId.trim(),
        telephonySeatEmail: seatEmail.trim() === '' ? null : seatEmail.trim(),
      },
      {
        onSuccess: (saved) => {
          toast.success('Telephony settings saved');
          setEnabled(saved.telephonyEnabled);
          setDid(saved.telephonyDid ?? '');
          setSeatAgentId(saved.telephonySeatAgentId ?? '');
          setSeatEmail(saved.telephonySeatEmail ?? '');
        },
        onError: (err: unknown) => {
          toast.error(err instanceof Error ? err.message : 'Could not save telephony settings');
        },
      },
    );
  }

  return (
    <Card data-qa="org-settings-telephony">
      <CardHeader>
        <CardTitle>Telephony</CardTitle>
        <CardDescription>
          Telecallers dial from this one number and customers see it on their phone, so a call-back
          reaches the office instead of an individual&apos;s mobile.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4 space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="telephony-enabled">Calling from the CRM</Label>
            <p className="text-muted-foreground text-sm">
              Off means no call can be placed or received for this office. Call history stays.
            </p>
          </div>
          <Switch
            id="telephony-enabled"
            checked={enabled}
            onCheckedChange={setEnabled}
            aria-label="Enable calling from the CRM"
            data-qa="telephony-enabled"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="telephony-did">Virtual number</Label>
          <Input
            id="telephony-did"
            value={did}
            onChange={(event) => setDid(event.currentTarget.value)}
            placeholder="+918645625049"
            inputMode="tel"
            aria-invalid={error !== null}
            aria-describedby={error === null ? 'telephony-did-help' : 'telephony-did-error'}
            data-qa="telephony-did"
            className="max-w-sm"
          />
          {error === null ? (
            <p id="telephony-did-help" className="text-muted-foreground text-sm">
              +91 followed by ten digits. This is the number the provider assigned to the office,
              not a telecaller&apos;s own phone.
            </p>
          ) : (
            <p id="telephony-did-error" role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
        </div>

        <div className="space-y-4 border-t pt-5">
          <div className="space-y-1">
            <Label htmlFor="telephony-seat-agent">Shared FreJun account</Label>
            <p className="text-muted-foreground text-sm">
              One FreJun login serves the whole office for now, because each FreJun user is a paid
              seat. Telecallers without their own agent id dial through this account, and the card
              below records who has it signed in.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="telephony-seat-email">FreJun account email</Label>
              <Input
                id="telephony-seat-email"
                type="email"
                value={seatEmail}
                onChange={(event) => setSeatEmail(event.currentTarget.value)}
                placeholder="contact@example.in"
                data-qa="telephony-seat-email"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="telephony-seat-agent-id">Agent id</Label>
              <div className="flex gap-2">
                <Input
                  id="telephony-seat-agent-id"
                  value={seatAgentId}
                  onChange={(event) => setSeatAgentId(event.currentTarget.value)}
                  placeholder="50aVB9g"
                  data-qa="telephony-seat-agent-id"
                />
                {/* FreJun's dashboard does not show this id anywhere, so a
                    typo is undiscoverable until a call fails. One button asks
                    the vendor for it instead. */}
                <Button
                  type="button"
                  variant="outline"
                  onClick={lookUpAgentId}
                  disabled={lookup.isPending || seatEmail.trim() === ''}
                  data-qa="telephony-seat-agent-lookup"
                >
                  {lookup.isPending ? 'Looking...' : 'Look up'}
                </Button>
              </div>
              {lookupNote !== null && (
                <p
                  className={cn(
                    'text-sm',
                    lookup.isError || lookupNote.found === false
                      ? 'text-destructive'
                      : 'text-muted-foreground',
                  )}
                  data-qa="telephony-seat-agent-lookup-note"
                >
                  {lookupNote.text}
                </p>
              )}
            </div>
          </div>
          <p className="text-muted-foreground text-sm">
            The agent id is the <code>user_id</code> FreJun keeps for that account. It is not shown
            anywhere in the FreJun dashboard, so press <strong>Look up</strong> with the email
            filled in and the id is taken from FreJun directly. The email is what FreJun uses to
            find it, so the rota cannot move the seat without both.
          </p>
        </div>

        {/* One commit for the whole section (owner, 2026-12-12): every field above
            is saved by this button, so it sits at the end of the box rather than
            between the number and the account it belongs to. */}
        <div className="flex items-center gap-3 border-t pt-5">
          <Button
            onClick={save}
            isLoading={update.isPending}
            loadingText="Saving..."
            disabled={!dirty}
            data-qa="telephony-save"
          >
            Save telephony settings
          </Button>
          <p className="text-muted-foreground text-sm">
            {dirty ? 'Unsaved changes.' : 'Everything above is saved.'}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Who is holding the shared FreJun account (T-FREJUN-ROTA, 2026-12-12).
 *
 * Separate from the card above because it is an org-wide handover with an audit
 * row, not a form field. It no longer has a vendor effect: on this plan calls
 * ring in the FreJun web app of whoever is signed in, so the honest thing to
 * show is who was marked and when, never "confirmed by FreJun".
 */
function SeatRotaCard() {
  const duty = useTelephonyDuty();
  const users = useUsers({ includePhone: true, limit: 200 });
  const setDuty = useSetTelephonyDuty();
  const [selected, setSelected] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  const state = duty.data;
  // Rendered once: a missing or unparseable timestamp drops the clause instead
  // of printing "Invalid Date" into a sentence.
  const markedLabel = formatMarkedAt(state?.markedAt ?? null);
  // Everyone can hold the account now: it is a login, not a phone. People with
  // their own agent id are listed too, and the server logs that their own seat
  // still wins, which is a truth worth seeing rather than hiding.
  const candidates = users.data?.rows ?? [];
  const current = selected !== '' ? selected : (state?.dutyUserId ?? '');

  function save(): void {
    if (current === '') {
      setError('Choose the person who is taking the calls.');
      return;
    }
    setError(null);
    setDuty.mutate(current, {
      onSuccess: (next) => {
        toast.success(
          `${next.dutyUserName ?? 'The selected person'} is now on the shared FreJun account.`,
        );
        setSelected('');
      },
      onError: (err: unknown) => {
        // The server's message is written for a person. Shown verbatim, never
        // paraphrased.
        setError(err instanceof Error ? err.message : 'Could not mark who is on duty');
      },
    });
  }

  return (
    <Card data-qa="org-settings-telephony-rota">
      <CardHeader>
        <CardTitle>Who is on the shared FreJun account</CardTitle>
        <CardDescription>
          Optional. One FreJun account takes every call, and calls ring in its web app, not on a
          mobile. Marking someone here only tells the team who holds the login today; it never
          blocks anyone from dialling.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4 space-y-4">
        {duty.isLoading ? (
          <Skeleton variant="text" />
        ) : state === undefined ? (
          <p role="alert" className="text-destructive text-sm">
            Could not read who is on the shared account.
          </p>
        ) : (
          <>
            <p className="text-sm" data-qa="telephony-duty-current">
              {state.dutyUserName === null ? (
                <>
                  Nobody is marked yet. Until someone is, calls placed through the shared account
                  have no one waiting to answer them.
                </>
              ) : (
                <>
                  <strong>{state.dutyUserName}</strong> is on the shared account
                  {markedLabel === null ? '.' : `, marked ${markedLabel}.`}
                </>
              )}
            </p>

            {state.sharedSeatInUse ? null : (
              <p className="text-muted-foreground text-sm">
                Every telecaller now has their own FreJun agent id, so calls no longer go through
                the shared account. This card has nothing left to track.
              </p>
            )}

            <div className="space-y-2">
              <Label htmlFor="telephony-duty-user">On duty</Label>
              <select
                id="telephony-duty-user"
                value={current}
                onChange={(event) => setSelected(event.currentTarget.value)}
                data-qa="telephony-duty-user"
                className="border-input bg-background w-full max-w-sm rounded-md border px-3 py-2 text-sm"
              >
                <option value="">Choose a person</option>
                {candidates.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground text-sm">
                Anyone on the team can hold the account. They sign in to FreJun in their browser,
                and calls ring there.
              </p>
            </div>

            {error === null ? null : (
              <p role="alert" className="text-destructive text-sm" data-qa="telephony-duty-error">
                {error}
              </p>
            )}

            <Button
              onClick={save}
              isLoading={setDuty.isPending}
              loadingText="Marking..."
              disabled={current === '' || current === state.dutyUserId}
              data-qa="telephony-duty-save"
            >
              Mark them on duty
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default function OrgSettingsPage() {
  const query = useOrgSettings();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        breadcrumb={[{ label: 'Admin' }, { label: 'Settings' }]}
        subtitle="Organization-wide preferences."
      />
      {query.isLoading ? (
        <Skeleton variant="text" />
      ) : query.error !== null && query.error !== undefined ? (
        <p role="alert" className="text-destructive text-sm">
          Could not load settings: {query.error.message}
        </p>
      ) : query.data !== undefined ? (
        <>
          <OrgSettingsForm initial={query.data} />
          <TelephonyCard initial={query.data} />
          <SeatRotaCard />
        </>
      ) : null}
    </div>
  );
}
