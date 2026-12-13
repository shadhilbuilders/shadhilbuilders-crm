'use client';

// LeadReassignDialog - assign a lead to another staff member (manager →
// teammate, or admin → any assignable user). Triggered from the lead detail
// action panel (LeadActionPanel).
//
// Uses the props-API `<Form>` (react-hook-form + zodResolver) with:
//   - a native `type: 'combobox'` field that lists 10 assignable users by
//     DEFAULT (shown on open) via `useUsers({ limit: 10 })`, then switches
//     to a REMOTE autosuggest fetch (GET /api/users?search=&limit=10,
//     debounced) once the user types. The users endpoint is server-scoped by
//     the actor: MANAGER → own team only; ADMIN/OWNER → all. We additionally
//     filter client-side to the assignable roles (TELECALLER/SALES_EXEC/
//     MANAGER, via `isLinkableStaffRole` + `canRoleOwnState`) and exclude the
//     current owner.
//   - a `type: 'textarea'` reason field. `reason` is REQUIRED by
//     ReassignLeadDto (drives the audit trail + manager visibility).
//
// Form validation is zod (both fields) - validation errors render inline
// under the fields; the mutation lives in the Dialog shell (the footer
// button's isLoading). Mirrors LeadEditDialog / ConvertFormBody.
import { Button, Dialog, Form, FormFieldItemType, Textarea, toast } from '@paalstack/react-ui';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMemo } from 'react';
import { useForm, type ControllerFieldState, type ControllerRenderProps } from 'react-hook-form';
import { z } from 'zod';

import { api, qs, type Role } from '@/apis/client';
import {
  ASSIGN_REASON_SUGGESTIONS,
  ReasonSuggestions,
} from '@/components/shared/ReasonSuggestions';
import { useReassignLead } from '@/hooks/queries/crm';
import { useTeams } from '@/hooks/queries/teams';
import { useUsers } from '@/hooks/queries/users';
import { useProjectId } from '@/lib/tenant-context';
import { isLinkableStaffRole } from '@/lib/session';
import { canRoleOwnState } from '@/lib/lead-transitions';
import { NO_AUTOFILL_INPUT_PROPS } from '@/lib/no-autofill';

const FORM_ID = 'lead-reassign-form';

/** Minimal lead we reassign (from either the inbox row or the detail). */
export type LeadReassignTarget = {
  id: string;
  name: string;
  /** The lead's project, so the picker can offer only THAT project's staff. */
  projectId?: string | null;
  /** The lead's current state - only roles that can own it are offered. */
  status?: string;
};

export type LeadReassignDialogProps = {
  lead: LeadReassignTarget | null;
  /** The lead's current owner id - excluded from the assignee picker. */
  currentOwnerId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

// ---------------------------------------------------------------------------
// Zod schema (client-side; mirrors ReassignLeadDto + the service's guards)
// ---------------------------------------------------------------------------
const reassignSchema = z.object({
  assignee: z.string().min(1, 'Select a staff member to assign to'),
  reason: z
    .string()
    .trim()
    .min(1, 'A reason is required for the audit trail')
    .max(500, 'Reason must be 500 characters or fewer'),
});
type ReassignFormValues = z.infer<typeof reassignSchema>;

// ---------------------------------------------------------------------------
// Remote-autosuggest assignee fetch
// ---------------------------------------------------------------------------
// The actor's `/api/users?search=` call is server-scoped to their own team
// (MANAGER) or everyone (ADMIN/OWNER). We restrict to assignable staff roles
// and drop the current owner. The server re-enforces all of this.
/**
 * Is this user a legal reassign target?
 *
 * One predicate for both the default list and the remote search: the two used to
 * carry the same three conditions written twice, and a rule that lives in two
 * places drifts. `closedTeamIds` is the T-TEAM-LEADS-CLOSED half (2026-12-04) -
 * the server refuses a reassign into a team that was switched off, so the picker
 * must not offer its people.
 */
export function isAssignableAssignee(
  u: { id: string; role: Role; teamId?: string | null },
  opts: { currentOwnerId: string; status?: string; closedTeamIds: ReadonlySet<string> },
): boolean {
  if (u.id === opts.currentOwnerId) return false;
  if (!isLinkableStaffRole(u.role)) return false;
  if (!canRoleOwnState(opts.status, u.role)) return false;
  if (u.teamId !== undefined && u.teamId !== null && opts.closedTeamIds.has(u.teamId)) {
    return false;
  }
  return true;
}

async function fetchAssignees(
  query: string,
  currentOwnerId: string,
  projectId: string | null,
  status: string | undefined,
  closedTeamIds: ReadonlySet<string>,
): Promise<Array<{ value: string; label: string }>> {
  const q = query.trim();
  const res = await api<{
    rows: Array<{ id: string; name: string; email: string; role: Role; teamId?: string | null }>;
  }>(
    // projectId narrows to the lead's OWN project staff. Without it the remote
    // search offered staff from other projects - and, for an admin/owner, from
    // other organisations (T-USER-PROJECT-SCOPE).
    `/users${qs({
      search: q.length > 0 ? q : undefined,
      projectId: projectId ?? undefined,
      availableOnly: 'true',
      limit: 10,
    })}`,
  );
  return (res.rows ?? [])
    .filter((u) => isAssignableAssignee(u, { currentOwnerId, status, closedTeamIds }))
    .map((u) => ({ value: u.id, label: `${u.name} (${u.email})` }));
}

// ---------------------------------------------------------------------------
// Form body (exported for tests - jsdom portal rule: render THIS)
// ---------------------------------------------------------------------------
export function LeadReassignFormBody({
  currentOwnerId,
  projectId,
  status,
  isPending = false,
  onSubmit,
}: {
  currentOwnerId: string;
  projectId: string | null;
  status?: string;
  /** True while the reassign mutation is in flight - hides the reason chips. */
  isPending?: boolean;
  onSubmit: (values: ReassignFormValues) => void;
}) {
  const form = useForm<ReassignFormValues>({
    resolver: zodResolver(reassignSchema),
    defaultValues: { assignee: '', reason: '' },
    mode: 'onSubmit',
  });

  // Teams the admin switched off. Read here, so the picker and the server agree
  // on who is a valid target (T-TEAM-LEADS-CLOSED, 2026-12-04).
  const teamsQuery = useTeams();
  const closedTeamIds = useMemo(
    () => new Set((teamsQuery.data ?? []).filter((t) => t.acceptsLeads === false).map((t) => t.id)),
    [teamsQuery.data],
  );
  const fetchAssigneesBound = (query: string) =>
    fetchAssignees(query, currentOwnerId, projectId, status, closedTeamIds);

  // Default list shown when the picker opens (no typing yet): the first 10
  // staff, filtered to assignable roles + not the current owner. Once the
  // user types, fetchOptions takes over (remote search). Mirrors the
  // project member picker pattern.
  //
  // T-USER-PROJECT-SCOPE: scoped to the lead's PROJECT. Previously unscoped, so
  // the picker offered staff from other projects - and, for an admin/owner, from
  // other organisations entirely.
  const { data: defaultUsers } = useUsers({
    limit: 10,
    projectId: projectId ?? undefined,
    availableOnly: true,
  });
  const defaultOptions = useMemo(() => {
    return (defaultUsers?.rows ?? [])
      .filter((u) => isAssignableAssignee(u, { currentOwnerId, status, closedTeamIds }))
      .map((u) => ({ value: u.id, label: `${u.name} (${u.email})` }));
  }, [defaultUsers, currentOwnerId, status, closedTeamIds]);

  const fields: FormFieldItemType<ReassignFormValues>[] = [
    {
      type: 'combobox' as const,
      name: 'assignee' as const,
      label: 'Assign to',
      required: true,
      // No "email" here: Chrome reads the placeholder, decides this is an
      // address field, and draws its saved-address list over the results.
      placeholder: 'Search staff by name...',
      options: defaultOptions,
      description:
        'Telecallers, sales executives or managers on this project are assignable. Name or email both work.',
      comboboxProps: {
        inputProps: NO_AUTOFILL_INPUT_PROPS,
        fetchOptions: fetchAssigneesBound,
        fetchDebounce: 300,
        loadingMessage: 'Searching staff...',
        emptyOptionMessage: 'No assignable staff found.',
        selectOptionAsValue: true,
        'data-qa': 'lead-reassign-assignee',
        className: 'min-w-0',
      },
    },
    {
      // A custom renderer so the suggested-reason chips sit DIRECTLY under the
      // textarea, where the manager reads them. The field wrapper still owns
      // the label, description and inline error; only the control is ours.
      type: 'custom' as const,
      name: 'reason' as const,
      label: 'Reason',
      required: true,
      description: 'Required - recorded in the audit trail.',
      render: ({
        field,
        fieldState,
      }: {
        field: ControllerRenderProps<ReassignFormValues, 'assignee' | 'reason'>;
        fieldState: ControllerFieldState;
      }) => (
        <div className="space-y-1.5">
          <Textarea
            {...field}
            id={field.name}
            rows={2}
            maxLength={500}
            placeholder="e.g. handing off to the sales executive for site-visit follow-up"
            aria-invalid={fieldState.invalid}
            data-qa="lead-reassign-reason"
          />
          <ReasonSuggestions
            phrases={ASSIGN_REASON_SUGGESTIONS}
            // Three on screen, the rest behind More: ten instructions is more
            // than a manager reads while filling a two-line reason.
            visibleCount={3}
            value={typeof field.value === 'string' ? field.value : ''}
            onChange={field.onChange}
            disabled={isPending}
          />
        </div>
      ),
    },
  ];

  return (
    <Form<ReassignFormValues>
      id={FORM_ID}
      form={form}
      onSubmit={onSubmit}
      hideSubmitButton
      hideResetButton
      fields={fields}
    />
  );
}

// ---------------------------------------------------------------------------
// Dialog shell (owns the mutation + footer)
// ---------------------------------------------------------------------------
export function LeadReassignDialog({
  lead,
  currentOwnerId,
  open,
  onOpenChange,
}: LeadReassignDialogProps) {
  const reassign = useReassignLead();
  const activeProjectId = useProjectId();

  if (lead === null) return null;
  const target = lead;
  // The lead's own project wins; tenant context is the fallback (both call sites
  // are project-scoped routes, so it is the same project).
  const leadProjectId = lead.projectId ?? activeProjectId;

  function handleSubmit(values: ReassignFormValues) {
    reassign.mutate(
      { leadId: target.id, targetUserId: values.assignee, reason: values.reason.trim() },
      {
        onSuccess: () => {
          toast.success('Lead reassigned');
          onOpenChange(false);
        },
        onError: (error) => {
          // Server guard messages (403 team/role, 400 state-lane) arrive
          // verbatim from the BFF.
          const msg = error instanceof Error ? error.message : 'Reassign failed';
          toast.error(msg);
        },
      },
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      // Scrolls inside the viewport: the reason field, its chips and the footer
      // together outgrow a laptop once the assignee picker opens.
      contentClassName="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
      header={{
        title: `Assign "${target.name}"`,
        description:
          'Move ownership to another staff member. A reason is required for the audit trail.',
      }}
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={reassign.isPending}
            data-qa="lead-reassign-cancel"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={FORM_ID}
            isLoading={reassign.isPending}
            loadingText="Assigning..."
            data-qa="lead-reassign-confirm"
          >
            Assign
          </Button>
        </div>
      }
    >
      <LeadReassignFormBody
        currentOwnerId={currentOwnerId}
        projectId={leadProjectId}
        status={target.status}
        isPending={reassign.isPending}
        onSubmit={handleSubmit}
      />
    </Dialog>
  );
}
