'use client';

// Per-project Staff page - T-TEAM-AUTHORITATIVE (2026-09-13, Decision Audit
// Trail #39, design doc UI3). Projects link to TEAMS, never directly to
// users: this page is now a grouped ProjectTeam view (ProjectTeamList),
// replacing the per-user ProjectMembersBody link/unlink surface. Staff
// members shown here are team-derived only.
import { useProjects } from '@/hooks/queries';
import { isAdminLike, useSessionUser } from '@/lib/session';

import { Skeleton } from '@/components/shared/Skeleton';
import { ProjectTeamList } from '@/components/teams/project-team-list';
import { PageHeader } from '@/components/shared/PageHeader';
import { useProjectId } from '@/lib/tenant-context';

export default function ProjectStaffPage() {
  const { user, isPending: sessionPending } = useSessionUser();
  const projectId = useProjectId();
  const { data: projects } = useProjects();
  const project = projects?.find((p) => p.id === projectId) ?? null;

  // T-STAFF-SCOPE (2026-12-10, owner): "only shows their team team members for
  // telecaller/sales_exec/manager, but show all teams and their team members for
  // admin and owner".
  //
  // So everybody opens this page and the SERVER decides how much of it they see:
  // admin and owner get every team linked to the project, everyone else gets the
  // teams they belong to (a manager also gets the teams they lead). The roster
  // rows below are already filtered, so this page never has to re-derive who
  // counts as a colleague.
  //
  // Only ADMIN/OWNER can link or unlink a team - the design doc's authorization
  // matrix, stricter than the legacy ProjectMember surface.
  const canManage = isAdminLike(user?.role);

  if (sessionPending || projectId === null) {
    return <Skeleton variant="users" className="py-4" />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Staff"
        breadcrumb={[{ label: 'Work' }, { label: 'Staff' }]}
        subtitle={
          canManage
            ? project !== null
              ? `Teams linked to ${project.name}.`
              : 'Teams linked to this project.'
            : 'Your team on this project.'
        }
      />
      <div className="border-border rounded-lg border p-4">
        <ProjectTeamList
          projectId={projectId}
          projectName={project?.name ?? 'this project'}
          projectSlug={project?.slug ?? ''}
          canManage={canManage}
        />
      </div>
    </div>
  );
}
