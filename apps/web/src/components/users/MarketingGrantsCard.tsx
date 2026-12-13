'use client';

// MarketingGrantsCard - the project grants of a MARKETING_MANAGER (2026-12-11).
//
// A marketing manager owns no team and no lead, so the ONLY thing that gives it
// leads is a project granted here. The backend writes that as a
// `ProjectStaffRole kind='MARKETING'` row through
// /api/users/:id/marketing-projects, OWNER/ADMIN only. This card is the screen
// for it: what is granted now, remove one, add one from the projects the viewer
// can see.
//
// The empty state is the load-bearing copy. Revoking the last grant does not
// degrade the manager's workspace, it empties it, and the person doing the
// revoke should know that before they do it.
import { useMemo, useState } from 'react';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  toast,
} from '@paalstack/react-ui';
import { Combobox } from '@/components/shared/AppCombobox';
import { LuFolderKanban, LuPlus, LuX } from '@paalstack/react-icons/lu';

import { useProjects } from '@/hooks/queries/projects';
import {
  useGrantMarketingProject,
  useRevokeMarketingProject,
  useUserMarketingProjects,
} from '@/hooks/queries/users';

export function MarketingGrantsCard({ userId, userName }: { userId: string; userName: string }) {
  const grantsQuery = useUserMarketingProjects(userId);
  // The viewer is OWNER/ADMIN (the parent card is gated on that), and GET
  // /projects is scoped to what they can see - which is the right list to pick
  // from. A project the viewer cannot see is one they could not grant anyway.
  const projectsQuery = useProjects();
  const grantProject = useGrantMarketingProject();
  const revokeProject = useRevokeMarketingProject();
  const [selected, setSelected] = useState('');

  const granted = grantsQuery.data?.projects ?? [];
  const grantedIds = useMemo(() => new Set(granted.map((p) => p.projectId)), [granted]);
  const candidates = useMemo(
    () =>
      (projectsQuery.data ?? [])
        .filter((project) => !grantedIds.has(project.id))
        .map((project) => ({ value: project.id, label: project.name })),
    [projectsQuery.data, grantedIds],
  );

  function handleGrant() {
    if (selected.length === 0) return;
    grantProject.mutate(
      { userId, projectId: selected },
      {
        onSuccess: () => {
          toast.success(`Project granted to ${userName}`);
          setSelected('');
        },
        onError: (error) => {
          toast.error(error instanceof Error ? error.message : 'Could not grant the project');
        },
      },
    );
  }

  function handleRevoke(projectId: string, name: string) {
    revokeProject.mutate(
      { userId, projectId },
      {
        onSuccess: () => {
          toast.success(`${name} removed from ${userName}`);
        },
        onError: (error) => {
          toast.error(error instanceof Error ? error.message : 'Could not remove the project');
        },
      },
    );
  }

  return (
    <Card data-qa="user-marketing-grants-card">
      <CardHeader>
        <CardTitle className="text-base">Marketing projects</CardTitle>
        <p className="text-muted-foreground text-sm">
          Leads of these projects are the whole workspace of a marketing manager. A manager with no
          granted project sees nothing: no projects, no leads, no numbers.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {grantsQuery.isLoading ? (
          <p className="text-muted-foreground text-sm" role="status">
            Loading granted projects...
          </p>
        ) : grantsQuery.error !== null && grantsQuery.error !== undefined ? (
          <div className="border-destructive/40 bg-destructive/5 rounded-lg border p-4 text-center">
            <p className="text-sm font-medium">Couldn&apos;t load the granted projects.</p>
            <p className="text-muted-foreground mt-1 text-xs">
              {grantsQuery.error instanceof Error ? grantsQuery.error.message : 'Unexpected error.'}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="mt-3"
              onClick={() => void grantsQuery.refetch()}
              data-qa="user-marketing-grants-retry"
            >
              Try again
            </Button>
          </div>
        ) : granted.length === 0 ? (
          <div
            className="flex flex-col items-center gap-1 py-6 text-center"
            data-qa="user-marketing-grants-empty"
          >
            <LuFolderKanban className="text-muted-foreground size-6" />
            <p className="text-sm font-medium">No project granted yet.</p>
            <p className="text-muted-foreground max-w-md text-sm">
              Until a project is granted, this marketing manager opens an empty workspace. Grant one
              below to give the role its leads.
            </p>
          </div>
        ) : (
          <ul className="space-y-2" data-qa="user-marketing-grants-list">
            {granted.map((project) => (
              <li
                key={project.projectId}
                className="flex items-center justify-between gap-3 rounded-lg border p-2 pl-3"
                data-qa={`user-marketing-grant-${project.projectId}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-medium">{project.name}</span>
                  <Badge variant="outline" className="font-mono text-xs">
                    {project.slug}
                  </Badge>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => handleRevoke(project.projectId, project.name)}
                  disabled={revokeProject.isPending}
                  data-qa={`user-marketing-grant-remove-${project.projectId}`}
                  aria-label={`Remove ${project.name} from ${userName}`}
                  leftIcon={<LuX className="size-4" />}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Combobox
            value={selected}
            onValueChange={(value) => setSelected(value ?? '')}
            options={candidates}
            placeholder={
              candidates.length === 0
                ? 'Every visible project is already granted'
                : 'Search projects...'
            }
            disabled={candidates.length === 0 || grantProject.isPending}
            selectOptionAsValue
            className="min-w-0 flex-1"
            data-qa="user-marketing-grant-picker"

            inputProps={{ autoComplete: 'off' }}
          />
          <Button
            type="button"
            onClick={handleGrant}
            disabled={selected.length === 0 || grantProject.isPending}
            isLoading={grantProject.isPending}
            loadingText="Granting..."
            data-qa="user-marketing-grant-button"
            leftIcon={<LuPlus className="size-4" />}
          >
            Grant project
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
