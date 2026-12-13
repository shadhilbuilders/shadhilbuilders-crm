'use client';

// ProjectTeamList - T-TEAM-AUTHORITATIVE (2026-09-13, Decision Audit Trail
// #39). Design doc UI3: replaces the per-user ProjectMembersBody on the
// project Staff page with a grouped, one-at-a-time expandable ProjectTeam
// view. Projects link to TEAMS (never directly to users) - staff members
// shown here are team-derived only, backed by
// GET/POST/DELETE /api/projects/:projectId/teams.
//
// Hierarchy (design doc): (1) project identity + Owner/Admin-only "Link
// team", (2) linked-team summary rows (name, manager, member count, lead
// count, unlink status), (3) one-at-a-time expandable read-only member
// lists. The first team opens by default only when there's exactly one
// linked team; otherwise everything starts collapsed.
import { useEffect, useMemo, useState } from 'react';
import {
  AccordionContent,
  AccordionItem,
  AccordionRoot,
  AccordionTrigger,
  AlertDialog,
  Badge,
  Button,
  Dialog,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  Label,
  Switch,
  toast,
  TypographyP,
} from '@paalstack/react-ui';
import { Combobox } from '@/components/shared/AppCombobox';
import { LuEllipsis, LuPlus } from '@paalstack/react-icons/lu';
import { canLeadPhotos, type Role } from '@shadhil/api-types';

import { ApiError } from '@/apis/client';
import { useTeams } from '@/hooks/queries/teams';
import {
  useLinkProjectTeam,
  useProjectTeams,
  useUnlinkProjectTeam,
  type ProjectTeamRow,
  type TeamMembership,
} from '@/hooks/queries/project-teams';
import { useSetPhotoLead } from '@/hooks/queries/customer-progress';
import { labelFor } from '@/lib/labels';
import { orgHref } from '@/lib/nav';
import { useSessionUser } from '@/lib/session';
import { useOrgSlug } from '@/lib/tenant-context';
import Link from 'next/link';

export function ProjectTeamList({
  projectId,
  projectName,
  projectSlug,
  canManage,
}: {
  projectId: string;
  projectName: string;
  projectSlug: string;
  /** Owner/Admin only - link/unlink is stricter than ProjectMember's
   * MANAGER-inclusive canManageProjectMembers (design doc auth matrix). */
  canManage: boolean;
}) {
  const query = useProjectTeams(projectId);
  const [linkOpen, setLinkOpen] = useState(false);
  // One open team at a time. Base UI still reports the value as an array.
  const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);

  const teams = query.data?.teams ?? [];

  const { user } = useSessionUser();
  // T-STAFF-OWN-TEAM (2026-12-13, owner): a rep must not have to click to see
  // their own colleagues, so the team they SIT ON opens automatically. A
  // manager who leads three teams but sits on one lands with that one open and
  // the others closed - "belongs to" means the viewer appears in the roster,
  // not that they can see the team. Falls back to the single-team rule below.
  useEffect(() => {
    if (expandedTeamId !== null) return;
    const own = teams.find((t) => t.members.some((m) => m.userId === user?.id));
    if (own !== undefined) {
      setExpandedTeamId(own.teamId);
      return;
    }
    if (teams.length === 1) setExpandedTeamId(teams[0]!.teamId);
    // `expandedTeamId` guard keeps this a one-shot even though `teams` is a new
    // array each render.
  }, [teams, user?.id, expandedTeamId]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <TypographyP className="text-muted-foreground text-sm">
          {teams.length === 1 ? '1 linked team' : `${teams.length} linked teams`}
        </TypographyP>
        {canManage ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setLinkOpen(true)}
            data-qa="project-team-link-button"
            leftIcon={<LuPlus className="size-4" />}
          >
            Link team
          </Button>
        ) : null}
      </div>

      {query.isLoading ? (
        <TeamListSkeleton />
      ) : query.error !== null && query.error !== undefined ? (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 rounded-lg border p-6 text-center"
        >
          <p className="text-sm font-medium">Couldn&apos;t load linked teams.</p>
          <p className="text-muted-foreground mt-1 text-xs">
            {query.error instanceof Error ? query.error.message : 'Unexpected error.'}
          </p>
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => void query.refetch()}
            data-qa="project-teams-retry"
          >
            Try again
          </Button>
        </div>
      ) : teams.length === 0 ? (
        <div className="border-border rounded-lg border p-10 text-center text-sm">
          <TypographyP className="text-xl font-medium">
            No teams work on this project yet
          </TypographyP>
          {canManage ? (
            <TypographyP className="text-muted-foreground mt-1 text-sm">
              Link a team so its members and manager get project access.
            </TypographyP>
          ) : (
            <TypographyP className="text-muted-foreground mt-1 text-sm">
              None of your teams is linked to this project yet. Ask an admin to link it.
            </TypographyP>
          )}
        </div>
      ) : (
        <AccordionRoot<string>
          value={expandedTeamId === null ? [] : [expandedTeamId]}
          onValueChange={(next) => {
            setExpandedTeamId(next[0] ?? null);
          }}
          className="space-y-4"
        >
          {teams.map((row) => (
            <AccordionItem
              key={row.teamId}
              value={row.teamId}
              className="data-open:bg-muted rounded-lg border"
            >
              <div className="hover:bg-muted flex items-center justify-between gap-2 rounded-lg pr-2 pl-3 [&>h3]:flex-1">
                <AccordionTrigger
                  className="min-w-0 flex-1 px-3 py-2.5 **:data-[slot=accordion-trigger-icon]:hidden **:data-[slot=accordion-trigger-icon-up]:hidden"
                  data-qa={`project-team-toggle-${row.teamId}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{row.teamName}</span>
                    <span className="text-muted-foreground block truncate text-xs font-normal">
                      {row.manager?.name ?? 'No manager'} · {row.memberCount} member
                      {row.memberCount === 1 ? '' : 's'} · {row.leadCount} lead
                      {row.leadCount === 1 ? '' : 's'}
                    </span>
                  </span>
                </AccordionTrigger>
                {canManage ? (
                  <TeamRowActions
                    projectId={projectId}
                    projectName={projectName}
                    projectSlug={projectSlug}
                    row={row}
                  />
                ) : null}
              </div>
              <AccordionContent className="bg-background rounded-b-lg pt-2 pb-3">
                <MemberRoster members={row.members} projectId={projectId} canManage={canManage} />
              </AccordionContent>
            </AccordionItem>
          ))}
        </AccordionRoot>
      )}

      <LinkTeamDialog
        projectId={projectId}
        open={linkOpen}
        onOpenChange={setLinkOpen}
        alreadyLinkedTeamIds={teams.map((t) => t.teamId)}
      />
    </div>
  );
}

function TeamListSkeleton() {
  return (
    <div className="space-y-2" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="border-border h-14 animate-pulse rounded-lg border" />
      ))}
    </div>
  );
}

/**
 * Per-member load beside the role chip (item 9, 2026-12-13). Lead-working roles
 * get "N open" plus a muted "M closed"; a site engineer gets the villa count.
 *
 * Closed means WON or LOST - RNR, RESCHEDULED and NO_SHOW are still work
 * somebody owes and count as open. A `null` count means the database would not
 * let this viewer count that person's rows; it renders a dash, never a 0.
 */
function MemberLoad({
  role,
  load,
}: {
  role: TeamMembership['role'];
  load: Pick<TeamMembership, 'openLeads' | 'closedLeads' | 'unitsAssigned'>;
}) {
  if (role === 'ENGINEER') {
    if (load.unitsAssigned === null) return <UnknownLoad />;
    return (
      <Badge variant="outline" data-qa="member-units">
        {load.unitsAssigned} {load.unitsAssigned === 1 ? 'villa' : 'villas'}
      </Badge>
    );
  }
  if (load.openLeads === null || load.closedLeads === null) return <UnknownLoad />;
  return (
    <span className="flex items-center gap-1.5" data-qa="member-leads">
      <Badge variant="outline">{load.openLeads} open</Badge>
      <span className="text-muted-foreground text-xs tabular-nums">{load.closedLeads} closed</span>
    </span>
  );
}

/** A count this viewer may not compute. The title says why, so a dash never
 *  reads as "zero". */
function UnknownLoad() {
  return (
    <span
      className="text-muted-foreground text-xs"
      title="Your role cannot see this person's workload"
      data-qa="member-load-unknown"
    >
      -
    </span>
  );
}

function MemberRoster({
  members,
  projectId,
  canManage,
}: {
  members: TeamMembership[];
  projectId: string;
  canManage: boolean;
}) {
  if (members.length === 0) {
    return (
      <TypographyP className="text-muted-foreground pl-6 text-sm">No members yet.</TypographyP>
    );
  }
  // Manager first (design doc: "pins the team's manager first").
  const sorted = [...members].sort((a, b) => {
    if (a.isManagerSlot !== b.isManagerSlot) return a.isManagerSlot ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return (
    <div className="space-y-1 pl-6">
      {sorted.map((m) => (
        <div key={m.userId} className="flex items-center gap-2 py-1">
          <span className="min-w-0 truncate text-sm">{m.name}</span>
          {m.isManagerSlot ? (
            <Badge variant="primary" data-qa={`project-team-manager-badge-${m.userId}`}>
              Manager
            </Badge>
          ) : null}
          {!m.isManagerSlot && <Badge variant="outline">{labelFor('role', m.role)}</Badge>}
          {/* Per-member load (2026-12-13, owner): "12 open · 30 closed" for a
              lead-working role, the villa count for a site engineer. A count the
              database would not let this viewer compute arrives as null and
              renders a dash - a confident 0 would tell a rep their colleague has
              no work, which is a lie the UI must not tell. */}
          <MemberLoad role={m.role} load={m} />
          {/* The switch follows the ENDPOINT's authority, not the role label.
              Since 2026-11-29 that authority is ENGINEER or MANAGER only
              (@shadhil/api-types PHOTO_LEAD_ROLES): a telecaller or sales exec
              has no site surface, so the grant used to toast a success for
              something no page could use. `canManage` is still OWNER/ADMIN and
              setPhotoLead re-checks both gates server-side. */}
          {/* `m.role` arrives as a wire string; the roster payload types it loosely. */}
          {canManage && canLeadPhotos(m.role as Role) ? (
            <PhotoLeadToggle
              memberId={m.userId}
              memberName={m.name}
              projectId={projectId}
              photoLead={m.photoLead}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Issue #7 slice 1: per-project photo-lead authority switch (OWNER/ADMIN
 *  only; the endpoint enforces isAdminClass server-side regardless of this
 *  prop - the prop is a courtesy that hides the switch from managers).
 *  Checked state comes from the roster payload: ProjectTeamsService reads
 *  ProjectStaffRole(kind='PHOTO_LEAD') for the project and emits photoLead
 *  per member, so the server is the source of truth after every mutation. */
function PhotoLeadToggle({
  memberId,
  memberName,
  projectId,
  photoLead,
}: {
  memberId: string;
  memberName: string;
  projectId: string;
  photoLead: boolean;
}) {
  const setPhotoLead = useSetPhotoLead(projectId);
  // Rendered state comes from the roster payload (member.photoLead); the
  // mutation invalidates the teams query, so the switch re-renders from the
  // server truth after every grant/revoke. It is NOT a local optimistic
  // toggle - a hardwired `checked={false}` would send photoLead:true on
  // every click and make revoke impossible from the UI.
  return (
    <div className="ml-auto flex items-center gap-2" data-qa={`photo-lead-toggle-${memberId}`}>
      <Label className="text-muted-foreground text-xs">Photo lead</Label>
      <Switch
        checked={photoLead}
        onCheckedChange={(checked) =>
          setPhotoLead.mutate(
            { userId: memberId, photoLead: checked },
            {
              onSuccess: () =>
                toast.success(
                  `${memberName} ${checked ? 'can now' : 'can no longer'} correct and delete any site photo on this project, including teams they do not lead.`,
                ),
              onError: (error: unknown) =>
                toast.error(error instanceof Error ? error.message : 'Photo-lead update failed'),
            },
          )
        }
      />
    </div>
  );
}

function TeamRowActions({
  projectId,
  projectName,
  projectSlug,
  row,
}: {
  projectId: string;
  projectName: string;
  projectSlug: string;
  row: ProjectTeamRow;
}) {
  const orgSlug = useOrgSlug();
  const [confirming, setConfirming] = useState(false);
  const unlinkTeam = useUnlinkProjectTeam(projectId);

  function handleUnlink() {
    unlinkTeam.mutate(row.teamId, {
      onSuccess: () => {
        toast.success(`${row.teamName} unlinked from ${projectName}`);
        setConfirming(false);
      },
      onError: (error: unknown) => {
        toast.error(error instanceof Error ? error.message : 'Unlink failed');
      },
    });
  }

  const blockedByLeads = row.leadCount > 0;

  return (
    <>
      <DropdownMenuRoot>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Actions for ${row.teamName}`}
              data-qa={`project-team-actions-${row.teamId}`}
              className="h-11 w-11 shrink-0 pointer-fine:h-9 pointer-fine:w-9"
            >
              <LuEllipsis className="size-4" />
            </Button>
          }
        />
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuItem
            className="cursor-pointer"
            disabled={!row.canUnlink}
            onClick={() => setConfirming(true)}
            data-qa={`project-team-unlink-${row.teamId}`}
          >
            {blockedByLeads
              ? `Blocked: ${row.leadCount} lead${row.leadCount === 1 ? '' : 's'} assigned here`
              : 'Unlink from this project'}
          </DropdownMenuItem>
          {blockedByLeads ? (
            <DropdownMenuItem
              className="cursor-pointer"
              render={
                <Link
                  href={orgHref(orgSlug, `/projects/${projectSlug}/leads`)}
                  data-qa={`project-team-view-leads-${row.teamId}`}
                >
                  View leads for this team
                </Link>
              }
            />
          ) : null}
        </DropdownMenuContent>
      </DropdownMenuRoot>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open) setConfirming(false);
        }}
        trigger={null}
        header={{
          title: `Unlink ${row.teamName} from ${projectName}?`,
          description: `${row.memberCount} member${row.memberCount === 1 ? '' : 's'} will lose access to this project. Their team membership is unchanged.`,
        }}
        cancelButtonText="Cancel"
        confirmButtonText={unlinkTeam.isPending ? 'Unlinking...' : 'Unlink'}
        confirmButtonProps={{ variant: 'destructive', disabled: unlinkTeam.isPending }}
        onConfirm={handleUnlink}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}

function LinkTeamDialog({
  projectId,
  open,
  onOpenChange,
  alreadyLinkedTeamIds,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  alreadyLinkedTeamIds: string[];
}) {
  const teamsQuery = useTeams();
  const linkTeam = useLinkProjectTeam(projectId);
  const [selected, setSelected] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  const linkedSet = useMemo(() => new Set(alreadyLinkedTeamIds), [alreadyLinkedTeamIds]);
  // "active, manager-assigned, not-yet-linked teams" (design doc). Legacy
  // managerless teams are excluded from the picker.
  const candidates = useMemo(
    () =>
      (teamsQuery.data ?? [])
        .filter((t) => t.managerId !== null && !linkedSet.has(t.id))
        .map((t) => ({ value: t.id, label: `${t.name} (${t.managerName ?? 'unmanaged'})` })),
    [teamsQuery.data, linkedSet],
  );

  function handleLink() {
    if (!selected) return;
    setLinkError(null);
    linkTeam.mutate(selected, {
      onSuccess: (row) => {
        toast.success(`${row.teamName} linked to this project`);
        setSelected('');
        onOpenChange(false);
      },
      onError: (error: unknown) => {
        if (error instanceof ApiError) {
          setLinkError(error.message);
        } else {
          toast.error('Link failed');
        }
      },
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setSelected('');
          setLinkError(null);
        }
        onOpenChange(next);
      }}
      trigger={null}
      header={{
        title: 'Link a team to this project',
        description: 'Choose an active, manager-assigned team not already linked here.',
      }}
      contentClassName="sm:max-w-lg"
    >
      <div className="space-y-3">
        {candidates.length === 0 ? (
          <TypographyP className="text-muted-foreground text-sm">
            All eligible teams are already linked.
          </TypographyP>
        ) : (
          <Combobox
            value={selected}
            onValueChange={(v) => setSelected(v ?? '')}
            inputProps={{ autoComplete: 'off' }}
            options={candidates}
            placeholder="Search teams..."
            loadingMessage="Loading teams..."
            emptyOptionMessage="No matching teams."
            selectOptionAsValue
            className="w-full"
            data-qa="project-team-link-picker"
          />
        )}
        {linkError !== null ? (
          <p role="alert" className="text-destructive text-xs">
            {linkError}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={linkTeam.isPending}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleLink}
            disabled={!selected || linkTeam.isPending}
            isLoading={linkTeam.isPending}
            loadingText="Linking..."
            data-qa="project-team-link-confirm"
          >
            Link
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
