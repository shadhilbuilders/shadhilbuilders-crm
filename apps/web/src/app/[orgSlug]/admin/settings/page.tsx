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
import { useState } from 'react';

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
import { useSetTelephonyDuty, useTelephonyDuty } from '@/hooks/queries/telephony';
import { useUsers } from '@/hooks/queries/users';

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
  // T-FREJUN-ROTA (2026-12-12): one FreJun account can serve the whole office
  // while one telecaller dials at a time. These two fields are how that account
  // is named; who it rings is the rota card below, which has a vendor effect.
  const [seatAgentId, setSeatAgentId] = useState(initial.telephonySeatAgentId ?? '');
  const [seatEmail, setSeatEmail] = useState(initial.telephonySeatEmail ?? '');
  const [error, setError] = useState<string | null>(null);

  const savedDid = initial.telephonyDid ?? '';
  const dirty =
    enabled !== initial.telephonyEnabled ||
    did.trim() !== savedDid.trim() ||
    seatAgentId.trim() !== (initial.telephonySeatAgentId ?? '').trim() ||
    seatEmail.trim() !== (initial.telephonySeatEmail ?? '').trim();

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

        <Button
          onClick={save}
          isLoading={update.isPending}
          loadingText="Saving..."
          disabled={!dirty}
          data-qa="telephony-save"
        >
          Save telephony settings
        </Button>

        <div className="space-y-4 border-t pt-5">
          <div className="space-y-1">
            <Label htmlFor="telephony-seat-agent">Shared FreJun account</Label>
            <p className="text-muted-foreground text-sm">
              One FreJun login serves the whole office for now, because each FreJun user is a paid
              seat. Telecallers without their own agent id dial through this account, and the rota
              below decides whose phone it rings.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="telephony-seat-agent-id">Agent id</Label>
              <Input
                id="telephony-seat-agent-id"
                value={seatAgentId}
                onChange={(event) => setSeatAgentId(event.currentTarget.value)}
                placeholder="50aVB9g"
                data-qa="telephony-seat-agent-id"
              />
            </div>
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
          </div>
          <p className="text-muted-foreground text-sm">
            The agent id is the <code>user_id</code> FreJun shows for that account. The email is
            what FreJun uses to find it, so the rota cannot move the seat without both.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Who the shared FreJun seat rings (T-FREJUN-ROTA, 2026-12-12).
 *
 * Separate from the card above on purpose: saving this one has a VENDOR side
 * effect, so it commits on its own and reports the provider's refusal in the
 * provider's own words. The screen never says "on duty" unless the server
 * confirmed FreJun accepted the change, which is why the last-synced line is
 * shown rather than assumed.
 */
function SeatRotaCard() {
  const duty = useTelephonyDuty();
  const users = useUsers({ includePhone: true, limit: 200 });
  const setDuty = useSetTelephonyDuty();
  const [selected, setSelected] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  const state = duty.data;
  const candidates = (users.data?.rows ?? []).filter(
    (row) => typeof row.phone === 'string' && row.phone.trim() !== '',
  );
  const current = selected !== '' ? selected : (state?.dutyUserId ?? '');

  function save(): void {
    if (current === '') {
      setError('Choose the person whose phone should ring.');
      return;
    }
    setError(null);
    setDuty.mutate(current, {
      onSuccess: (next) => {
        toast.success(
          `Calls through the shared number now ring ${next.dutyUserName ?? 'the selected person'}`,
        );
        setSelected('');
      },
      onError: (err: unknown) => {
        // The server's message is either its own sentence or the provider's, and
        // both are written for a person. Shown verbatim, never paraphrased.
        setError(err instanceof Error ? err.message : 'Could not move the shared number');
      },
    });
  }

  return (
    <Card data-qa="org-settings-telephony-rota">
      <CardHeader>
        <CardTitle>Who the shared number rings</CardTitle>
        <CardDescription>
          Calls placed through the shared FreJun account ring one mobile at a time. Set it to
          whoever is taking calls today. Telecallers who have their own agent id are not affected.
        </CardDescription>
      </CardHeader>
      <CardContent className="mt-4 space-y-4">
        {duty.isLoading ? (
          <Skeleton variant="text" />
        ) : state === undefined ? (
          <p role="alert" className="text-destructive text-sm">
            Could not read the current rota.
          </p>
        ) : (
          <>
            <p className="text-sm" data-qa="telephony-duty-current">
              {state.dutyUserName === null ? (
                <>
                  No one is on duty yet. Until someone is, calls through the shared number have no
                  phone to ring.
                </>
              ) : (
                <>
                  Calls ring <strong>{state.dutyUserName}</strong>
                  {state.dutyUserPhone === null ? null : ` (${state.dutyUserPhone})`}
                  {state.syncedAt === null
                    ? '.'
                    : `, last confirmed by FreJun ${new Date(state.syncedAt).toLocaleString()}.`}
                </>
              )}
            </p>

            {state.sharedSeatInUse ? null : (
              <p className="text-muted-foreground text-sm">
                Every telecaller now has their own FreJun agent id, so calls no longer route through
                the shared account. This rota has nothing left to move.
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
                    {row.phone === undefined || row.phone === null ? '' : ` - ${row.phone}`}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground text-sm">
                Only people with a mobile saved in Users can be on duty, because that is the number
                FreJun rings.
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
              loadingText="Moving the number..."
              disabled={current === '' || current === state.dutyUserId}
              data-qa="telephony-duty-save"
            >
              Put them on duty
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
