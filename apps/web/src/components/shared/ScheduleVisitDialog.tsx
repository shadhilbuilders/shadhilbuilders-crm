'use client';

// ScheduleVisitDialog - form for creating a site visit.
//
// Used inside the visits page (Schedule button) and inside the lead
// detail page (when the lead is in VISIT_REQUESTED / VISIT_SCHEDULED).
// Fields match the CreateSiteVisitDto Zod schema in
// packages/api-types/src/visits.ts - the server validates the same
// shape and surfaces errors verbatim via toast.
//
// scheduledFor is required (must be in the future per the Zod refine).
// salesExecId - "who attends" - is OPTIONAL FOR EVERYONE as of 2026-12-04
// (owner's call). Leaving it blank means the booking holds the visit themselves;
// naming someone still requires a conductor (SALES_EXEC or higher), which the
// server validates.
//
// HISTORY, because the old rule had a real reason and its cost is still real:
// a telecaller used to be FORCED to name a sales exec. `create` set
// `userId = dto.salesExecId ?? actor.sub` and then rejected any non-conductor
// assignee, so a blank field 400'd; and the picker was empty for a telecaller
// (it read `/users/project/:id/sales-execs`, which returns [] for them), so the
// fix at the time was a team-sourced picker plus `required`. The owner has since
// decided a booking that cannot be made is worse than one a manager has to
// close: a telecaller-held visit can only be marked NO_SHOW by that telecaller,
// so a manager/admin closes it as COMPLETED and the lead moves on. That
// consequence is deliberate - see `resolveAssignee` in visits.service.ts.
import { useEffect, useMemo } from 'react';

import type { FormFieldItemType } from '@paalstack/react-ui';
import { Button, Dialog, Form, toast } from '@paalstack/react-ui';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import z from 'zod';

import { useCreateVisit, useLeads } from '@/hooks/queries/crm';
import { useProjectId } from '@/lib/tenant-context';
import { useProjectSalesExecs, useTeamMembers } from '@/hooks/queries/users';
import { isAdminLike, useSessionUser } from '@/lib/session';
import { canConductVisit, coOwnerClash } from '@/lib/visit-conductor';
import { labelFor } from '@/lib/labels';
import { SCHEDULABLE_LEAD_STATES } from '@shadhil/api-types';
import { NO_AUTOFILL_INPUT_PROPS } from '@/lib/no-autofill';

// The lead states that can accept a site visit come from
// `@shadhil/api-types` (SCHEDULABLE_LEAD_STATES), NOT a local copy: the server
// guard, this picker and the queue's row-action matrix all read the same list.
// They were three copies until 2026-09-30, and they disagreed - this picker and
// the queue offered a NO_SHOW lead while the server answered 400.
// Listing the states is still the point: the picker must never offer a lead the
// create would reject.

// Client-side validation mirroring CreateSiteVisitDtoSchema in
// packages/api-types/src/visits.ts. The date/time are separate HTML inputs
// (yyyy-MM-dd / HH:mm); we combine them and refine that the resulting
// datetime is in the future (same rule the server enforces).
const scheduleVisitSchema = z
  .object({
    leadId: z.string().min(1, 'Please select a lead'),
    scheduledForDate: z.string().min(1, 'Date is required'),
    scheduledForTime: z.string().min(1, 'Time is required'),
    salesExecId: z.string().optional(),
    notes: z.string().max(2000, 'Notes must be less than 2000 characters').trim().optional(),
  })
  .refine(
    (data) => {
      const dt = new Date(`${data.scheduledForDate}T${data.scheduledForTime}:00`);
      return !Number.isNaN(dt.getTime()) && dt.getTime() > Date.now();
    },
    { message: 'scheduledFor must be in the future', path: ['scheduledForDate'] },
  );

type FormValues = z.infer<typeof scheduleVisitSchema>;

type ScheduleVisitDialogProps = {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  /** Pre-select a lead (e.g. from the lead detail page). */
  initialLeadId?: string;
  /** Pre-fill the date/time (e.g. from a calendar slot click). */
  initialDate?: Date;
  /** Hide the lead picker when a lead is pre-selected. */
  hideLeadPicker?: boolean;
  /** Called after a successful create with the new visit row. */
  onCreated?: () => void;
  /**
   * Called with the visit's scheduled time, so a DATE-SCOPED view (the calendar)
   * can centre itself on the date the user just booked.
   *
   * WHY THIS EXISTS: the calendar renders only the period it is showing, so a
   * visit dated outside it is invisible right after creation - the user schedules,
   * sees nothing change, and reasonably concludes the create failed.
   *
   * Gives the DATE, not a week-start: rounding to a week here (in the dialog) would
   * be wrong for the agenda view, which is scoped to a MONTH. A week containing the
   * 1st belongs to the previous month, so a week-rounded view would show the wrong
   * month - the `onScheduledDate` receiver decides how to represent the date.
   *
   * Optional: callers with no date-scoped view (the lead panel, the dashboard's
   * today card) omit it and nothing changes for them.
   */
  onScheduledDate?: (scheduledFor: Date) => void;
};

export function ScheduleVisitDialog({
  open,
  onOpenChange,
  initialLeadId,
  initialDate,
  hideLeadPicker = false,
  onCreated,
  onScheduledDate,
}: ScheduleVisitDialogProps) {
  const createVisit = useCreateVisit();
  const { user } = useSessionUser();
  // NOT useParams<{projectId}>(): the route is
  // /[orgSlug]/projects/[projectSlug]/... so there is no `projectId` param and
  // this was permanently undefined, which silently disabled the exec query
  // (`enabled: projectId !== undefined`). The tenant context resolves the ACTIVE
  // project properly and is what the rest of the app uses.
  const projectIdFromContext = useProjectId();
  const projectId = projectIdFromContext ?? undefined;

  // Only fetch leads that can actually accept a visit (see
  // SCHEDULABLE_LEAD_STATES) so the picker never offers a lead that
  // the server will reject.
  const leadsQuery = useLeads({ limit: 100, state: [...SCHEDULABLE_LEAD_STATES] });

  // Sales execs for this project, resolved server-side by role:
  //   - MANAGER: execs in the manager's own team who own leads in this project.
  //   - ADMIN/OWNER: all SALES_EXEC who own leads in this project.
  const isAdminOrOwner = user === null ? false : isAdminLike(user.role);
  const isManager = user !== null && user.role === 'MANAGER';
  const isTelecaller = user !== null && user.role === 'TELECALLER';
  const showExecPicker = isAdminOrOwner || isManager || isTelecaller;

  // Two different sources on purpose (see the T-DASH-QUEUE note at the top):
  // MANAGER/ADMIN use the project-scoped endpoint, but a TELECALLER must use the
  // team endpoint - the project-scoped one returns [] for them, which is why
  // their picker used to be empty with no way to proceed.
  const projectSalesExecsQuery = useProjectSalesExecs(projectId);
  const teamMembersQuery = useTeamMembers();
  const salesExecOptions = useMemo(() => {
    const asOption = (u: { id: string; name: string; role: string }) => ({
      value: u.id,
      label: `${u.name}${u.role === 'MANAGER' ? ' (manager)' : ''}`,
    });

    if (!showExecPicker) return [];

    // Only roles the SERVER accepts as the person attending: TELECALLER,
    // SALES_EXEC or MANAGER (2026-12-04 - a telecaller can conduct the visit
    // too, so offering one is no longer a 400).
    const assignable = (rows: unknown) =>
      Array.isArray(rows)
        ? (rows as { id: string; name: string; role: string }[]).filter(
            (u) => u.role === 'TELECALLER' || u.role === 'SALES_EXEC' || u.role === 'MANAGER',
          )
        : [];

    const fromProject = assignable(projectSalesExecsQuery.data);

    // The project-scoped list is fed by STAFFING on the project, but it can
    // still be empty (no team linked yet). Falling back to the actor's team
    // keeps the field usable instead of dead-ending the whole dialog on a
    // project whose staffing is incomplete.
    const source = fromProject.length > 0 ? fromProject : assignable(teamMembersQuery.data);
    return source.map(asOption);
  }, [showExecPicker, teamMembersQuery.data, projectSalesExecsQuery.data]);

  // Blank is always valid now (2026-12-04): the booking holds the visit, and a
  // telecaller is a legitimate conductor, so there is no role that must name
  // somebody. Kept as a comment so the next reader does not re-add the rule that
  // used to sit here.

  // When a lead is preselected AND the form has a real value for it, hide the
  // picker: from the work queue the telecaller clicked a specific lead, so
  // asking them to find that same lead again in a dropdown is busywork. Falls
  // back to showing the picker when there is nothing preselected.
  const hideLeadPickerEffective = hideLeadPicker || (initialLeadId ?? '').length > 0;

  // No per-role rule any more: the field is optional for everyone, so the
  // module-scope schema is the resolver's schema (2026-12-04).

  // Default to tomorrow at 10am - gives the user a sensible starting
  // point while still requiring them to confirm the date. When a calendar
  // slot is clicked, `initialDate` pre-fills the exact date/time instead.
  const defaultDate = useMemo(() => {
    if (initialDate !== undefined) {
      return initialDate.toISOString().slice(0, 10);
    }
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return d.toISOString().slice(0, 10);
  }, [initialDate]);

  const defaultTime = useMemo(() => {
    if (initialDate !== undefined) {
      return `${String(initialDate.getHours()).padStart(2, '0')}:${String(
        initialDate.getMinutes(),
      ).padStart(2, '0')}`;
    }
    return '10:00';
  }, [initialDate]);

  const form = useForm<FormValues>({
    resolver: zodResolver(scheduleVisitSchema),
    defaultValues: {
      leadId: initialLeadId ?? '',
      scheduledForDate: defaultDate,
      scheduledForTime: defaultTime,
      salesExecId: '',
      notes: '',
    },
    mode: 'onSubmit',
  });

  // Re-seed on open: `defaultValues` is only read at mount, so a dialog whose
  // `initialLeadId` changes (the queue opens it for a different lead each time)
  // would otherwise keep the FIRST lead forever. This is the bug that made the
  // preselected-lead flow unusable.
  useEffect(() => {
    if (!open) return;
    form.reset({
      leadId: initialLeadId ?? '',
      scheduledForDate: defaultDate,
      scheduledForTime: defaultTime,
      salesExecId: '',
      notes: '',
    });
  }, [open, initialLeadId, defaultDate, defaultTime, form]);

  // ── Co-owner pre-emption (2026-11-24) ─────────────────────────────────────
  // A lead that already carries a co-owner refuses a DIFFERENT conductor with a
  // 409, because that seat is what carries the current exec's read access. The
  // dialog now says so before the submit, and defaults the picker to whoever
  // holds the seat, so the valid choice is the one already made.
  //
  // Warn, never block: the server lets a MANAGER who already leads the lead's team
  // through, and this component cannot see team leadership (see lib/visit-conductor).
  const watchedLeadId = form.watch('leadId');
  const watchedExecId = form.watch('salesExecId') ?? '';
  const selectedLead = useMemo(() => {
    const rows = leadsQuery.data;
    if (!Array.isArray(rows) || watchedLeadId.length === 0) return null;
    return (
      (
        rows as Array<{
          id: string;
          ownerId?: string | null;
          coOwnerId?: string | null;
          coOwnerName?: string | null;
        }>
      ).find((r) => r.id === watchedLeadId) ?? null
    );
  }, [leadsQuery.data, watchedLeadId]);

  const conductorId = useMemo(() => {
    if (watchedExecId.length > 0) return watchedExecId;
    // A blank field means "me" for anyone who may conduct; for a telecaller it is
    // a 400, which the required-field rule above already prevents.
    return user !== null && canConductVisit(user.role) ? user.id : null;
  }, [watchedExecId, user]);

  const clash = selectedLead === null ? null : coOwnerClash(selectedLead, conductorId);

  // Default the picker to the person who already holds the seat, when they are one
  // of the options. This is the pre-emption that matters: most of these bookings
  // name the same exec again.
  useEffect(() => {
    if (!showExecPicker || selectedLead === null) return;
    const seat = selectedLead.coOwnerId ?? null;
    if (seat === null || (form.getValues('salesExecId') ?? '').length > 0) return;
    if (!salesExecOptions.some((o) => o.value === seat)) return;
    form.setValue('salesExecId', seat, { shouldValidate: false });
  }, [form, salesExecOptions, selectedLead, showExecPicker]);

  const leadOptions = useMemo(() => {
    const rows = leadsQuery.data;
    if (rows === undefined || !Array.isArray(rows)) return [];
    return rows.map((r) => {
      const row = r as { id: string; name?: string; status?: string };
      const statusLabel = typeof row.status === 'string' ? labelFor('lead', row.status) : '';
      return {
        value: row.id,
        label: `${row.name ?? 'Lead'}${statusLabel.length > 0 ? ` (${statusLabel})` : ''}`,
      };
    });
  }, [leadsQuery.data]);

  function onSubmit(values: FormValues) {
    // zodResolver already validated leadId + the future-datetime refine, so
    // no manual checks needed here. Combine date + time into an ISO datetime
    // with the user's local timezone offset.
    const localDateTime = new Date(`${values.scheduledForDate}T${values.scheduledForTime}:00`);

    const payload: {
      leadId: string;
      scheduledFor: string;
      salesExecId?: string;
      notes?: string;
    } = {
      leadId: values.leadId,
      scheduledFor: localDateTime.toISOString(),
    };
    if (values.salesExecId !== undefined && values.salesExecId.length > 0) {
      payload.salesExecId = values.salesExecId;
    }
    if (values.notes !== undefined && values.notes.trim().length > 0) {
      payload.notes = values.notes.trim();
    }

    createVisit.mutate(payload, {
      onSuccess: () => {
        toast.success('Visit scheduled');
        form.reset();
        onOpenChange(false);
        // Hand the view the booked date BEFORE it refetches, so a date-scoped
        // view (the calendar) can move to it. Without this the calendar stays on
        // its current month and the new visit renders off-screen, which reads as
        // a failed create.
        if (onScheduledDate !== undefined) onScheduledDate(localDateTime);
        if (onCreated !== undefined) onCreated();
      },
      onError: (e) => {
        toast.error(e instanceof Error ? e.message : 'Schedule failed');
      },
    });
  }

  const fields = [
    ...(hideLeadPickerEffective
      ? []
      : [
          {
            type: 'combobox' as const,
            name: 'leadId',
            label: 'Lead',
            required: true,
            options: leadOptions,
            placeholder: 'Search a lead...',
            comboboxProps: {
              inputProps: NO_AUTOFILL_INPUT_PROPS,
              emptyOptionMessage: 'No schedulable leads found',
              'data-qa': 'schedule-visit-lead',
              selectOptionAsValue: true,
            },
          },
        ]),
    {
      type: 'input' as const,
      name: 'scheduledForDate',
      label: 'Date',
      required: true,
      inputType: 'date',
      inputProps: { 'data-qa': 'schedule-visit-date' },
    },
    {
      type: 'input' as const,
      name: 'scheduledForTime',
      label: 'Time',
      required: true,
      inputType: 'time',
      inputProps: { 'data-qa': 'schedule-visit-time' },
    },
    ...(showExecPicker
      ? [
          {
            type: 'combobox' as const,
            name: 'salesExecId',
            // Optional for everyone (2026-12-04): blank means the booking holds
            // the visit. The label names the act, not a role, because a manager
            // or admin can conduct a visit too.
            label: 'Who attends (optional)',
            required: false,
            options: salesExecOptions,
            placeholder: 'Search a sales exec...',
            comboboxProps: {
              inputProps: NO_AUTOFILL_INPUT_PROPS,
              emptyOptionMessage:
                'No sales exec or manager available - add one to a team on this project',
              'data-qa': 'schedule-visit-sales-exec',
              selectOptionAsValue: true,
            },
          },
        ]
      : []),
    {
      type: 'textarea' as const,
      name: 'notes',
      label: 'Notes',
      placeholder: 'Customer requested morning slot; bring project brochure.',
      textareaProps: { rows: 3, maxLength: 2000 },
    },
  ];

  return (
    <Dialog
      trigger={null}
      header={{ title: 'Schedule a site visit' }}
      contentClassName="sm:max-w-lg"
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="schedule-visit-form"
            isLoading={createVisit.isPending}
            loadingText="Scheduling..."
            data-qa="schedule-visit-submit"
          >
            Schedule
          </Button>
        </div>
      }
      open={open}
      onOpenChange={onOpenChange}
    >
      {clash !== null ? (
        <p
          className="text-warning-soft-fg bg-warning-soft mb-3 rounded-md px-3 py-2 text-xs"
          data-qa="schedule-visit-coowner-note"
        >
          This lead's co-owner is {clash.coOwnerName ?? 'another person'}. Naming someone else will
          be refused unless the lead is reassigned or its co-owner cleared first.
        </p>
      ) : null}
      <Form
        id="schedule-visit-form"
        form={form}
        onSubmit={onSubmit}
        hideSubmitButton
        hideResetButton
        fields={fields as FormFieldItemType<FormValues>[]}
      />
    </Dialog>
  );
}
