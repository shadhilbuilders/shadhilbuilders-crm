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
  const [error, setError] = useState<string | null>(null);

  const savedDid = initial.telephonyDid ?? '';
  const dirty = enabled !== initial.telephonyEnabled || did.trim() !== savedDid.trim();

  function save(): void {
    const nextDid = did.trim() === '' ? null : did.trim();
    const invalid = telephonySettingsError({ enabled, did: did.trim() });
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    update.mutate(
      { telephonyEnabled: enabled, telephonyDid: nextDid },
      {
        onSuccess: (saved) => {
          toast.success('Telephony settings saved');
          setEnabled(saved.telephonyEnabled);
          setDid(saved.telephonyDid ?? '');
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
        </>
      ) : null}
    </div>
  );
}
