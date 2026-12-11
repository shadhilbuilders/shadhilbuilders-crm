// Per-project grants for the campaign role (2026-12-11).
//
// A MARKETING_MANAGER holds no team and owns no lead. Its entire lead surface is
// derived from `ProjectStaffRole kind='MARKETING'` through
// `app_marketing_project_ids()` in the RLS layer, so these three methods are the
// only way that role ever sees anything. Revoke every row and it has an empty
// workspace - which is the correct, safe default.
//
// Authority: OWNER/ADMIN only. A MANAGER must not grant, because a manager's own
// project visibility is team-scoped and they cannot see the grant list anyway;
// letting them write rows they cannot audit is how a quiet escalation starts.
// The database agrees: `project_staff_role_write_admin` accepts INSERT only when
// `app.user_role = 'ADMIN'`, and OWNER travels as ADMIN at that layer.
//
// The kind is a String discriminator, not an enum (the PHOTO_LEAD precedent), so
// no enum migration is needed to add it.
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { rlsContextFrom, withRlsContext } from '@shadhil/database';
import type { PrismaClient } from '@shadhil/database';
import type { JwtPayload } from '@shadhil/auth';
import type { MarketingProjectGrants } from '@shadhil/api-types';

import { canHoldMarketingProjects, isAdminClass } from './roles';
import { UsersBase } from './users.support';

/** The discriminator value. Exported so the tests and the RLS doc can name it. */
export const MARKETING_GRANT_KIND = 'MARKETING';

/** What a grant or revoke writes to the audit trail. */
const AUDIT_GRANTED = 'users.marketing_project_granted';
const AUDIT_REVOKED = 'users.marketing_project_revoked';

export class UsersMarketing extends UsersBase {
  /**
   * GET /api/users/:id/marketing-projects - the projects this marketing manager
   * may read. Also the editor's initial state.
   */
  async listGrants(actor: JwtPayload, targetUserId: string): Promise<MarketingProjectGrants> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const client = tx as unknown as PrismaClient;
      await this.assertTarget(client, actor, targetUserId);
      return this.readGrants(client, actor, targetUserId);
    });
  }

  /**
   * POST /api/users/:id/marketing-projects - grant one project.
   *
   * `update: {}` keeps an existing row untouched, so granting twice is a no-op
   * instead of a 409 the UI would have to explain.
   */
  async grantProject(
    actor: JwtPayload,
    targetUserId: string,
    projectId: string,
  ): Promise<MarketingProjectGrants> {
    this.assertAdmin(actor);

    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const client = tx as unknown as PrismaClient;
      await this.assertTarget(client, actor, targetUserId);

      // The project must be this org's. Without this the FK would happily accept
      // a project id from another tenant and the grant would point at nothing
      // the role could ever read - a silent no-op that looks like a success.
      const project = await client.project.findFirst({
        where: { id: projectId, organizationId: actor.organizationId },
        select: { id: true },
      });
      if (project === null) throw new NotFoundException('Project not found.');

      await client.projectStaffRole.upsert({
        where: {
          userId_projectId_kind: { userId: targetUserId, projectId, kind: MARKETING_GRANT_KIND },
        },
        update: {},
        create: {
          userId: targetUserId,
          projectId,
          kind: MARKETING_GRANT_KIND,
          organizationId: actor.organizationId,
          assignedById: actor.sub,
        },
      });

      await client.auditLog.create({
        data: {
          userId: actor.sub,
          action: AUDIT_GRANTED,
          organizationId: actor.organizationId,
          entityType: 'Project',
          entityId: projectId,
          before: {},
          after: { userId: targetUserId, kind: MARKETING_GRANT_KIND },
        },
      });

      return this.readGrants(client, actor, targetUserId);
    });
  }

  /**
   * DELETE /api/users/:id/marketing-projects/:projectId - revoke one project.
   *
   * Deleting a row that is not there succeeds. A revoke the caller asked for and
   * that leaves the world in the requested state is not an error.
   */
  async revokeProject(
    actor: JwtPayload,
    targetUserId: string,
    projectId: string,
  ): Promise<MarketingProjectGrants> {
    this.assertAdmin(actor);

    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const client = tx as unknown as PrismaClient;
      await this.assertTarget(client, actor, targetUserId);

      await client.projectStaffRole.deleteMany({
        where: {
          userId: targetUserId,
          projectId,
          kind: MARKETING_GRANT_KIND,
          organizationId: actor.organizationId,
        },
      });

      await client.auditLog.create({
        data: {
          userId: actor.sub,
          action: AUDIT_REVOKED,
          organizationId: actor.organizationId,
          entityType: 'Project',
          entityId: projectId,
          before: { userId: targetUserId, kind: MARKETING_GRANT_KIND },
          after: {},
        },
      });

      return this.readGrants(client, actor, targetUserId);
    });
  }

  /** OWNER/ADMIN only. Named, so the controller and the service cannot drift. */
  private assertAdmin(actor: JwtPayload): void {
    if (!isAdminClass(actor.role)) {
      throw new ForbiddenException(
        'Only an owner or an admin can grant projects to a marketing manager.',
      );
    }
  }

  /**
   * The target must be this org's live user AND a marketing manager. The role
   * check is the interesting half: granting these rows to a TELECALLER would
   * write authority the RLS policies ignore, so the page would report success
   * and change nothing.
   */
  private async assertTarget(
    client: PrismaClient,
    actor: JwtPayload,
    targetUserId: string,
  ): Promise<void> {
    const target = await client.user.findFirst({
      where: { id: targetUserId, organizationId: actor.organizationId, deletedAt: null },
      select: { id: true, role: true },
    });
    if (target === null) throw new NotFoundException('User not found.');

    if (!canHoldMarketingProjects(target.role)) {
      throw new BadRequestException(
        `A ${target.role} is not a marketing manager. Change the role first, then grant projects.`,
      );
    }
  }

  private async readGrants(
    client: PrismaClient,
    actor: JwtPayload,
    targetUserId: string,
  ): Promise<MarketingProjectGrants> {
    const rows = await client.projectStaffRole.findMany({
      where: {
        userId: targetUserId,
        kind: MARKETING_GRANT_KIND,
        organizationId: actor.organizationId,
      },
      select: { project: { select: { id: true, name: true, slug: true } } },
      orderBy: { project: { name: 'asc' } },
    });

    return {
      projects: rows.map((row) => ({
        projectId: row.project.id,
        name: row.project.name,
        slug: row.project.slug,
      })),
    };
  }
}
