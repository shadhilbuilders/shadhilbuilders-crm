// Site-updates unit list (2026-11-10): "whose villas does this person see on the
// Site updates page?" answered server-side, per role.
//
//   ENGINEER      -> villas assigned to them                    (scope ASSIGNED)
//   MANAGER       -> villas assigned to engineers on teams they lead, plus
//                    unassigned villas of those projects         (scope MANAGED)
//   ADMIN / OWNER -> every villa of the project                 (scope ALL)
//   anyone else   -> 403 (TELECALLER / SALES_EXEC / CUSTOMER have no site page)
//
// Capture is ENGINEER + MANAGER (2026-11-29): the engineer on their assigned
// villas, the manager on the villas of the engineers on the teams they lead and
// on villas no engineer owns yet (2026-11-30). ADMIN/OWNER review everything
// read-only. `canCapture` comes from CAPTURE_ROLES in @shadhil/api-types, the
// same list the API and RLS enforce.
// Money is never selected: the site page has no use for it, and the engineer
// shape is the least-privilege one for every audience.
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { JwtPayload } from '@shadhil/auth';
import { rlsContextFrom, withRlsContext, type Prisma, type PrismaClient } from '@shadhil/database';
import {
  canCaptureMedia,
  hasSitePage,
  type SiteUnitScope,
  type SiteUnitsResult,
} from '@shadhil/api-types';

import { toUnitRow, unitRowSelectFor } from '../inventory/unit-row';
import { extrasFor, loadUnitUpdateExtras } from '../inventory/unit-update-summary';
import { PrismaService } from '../prisma/prisma.module';

/** Hard cap on one site-units response (the page renders a map, not a table). */
export const SITE_UNITS_CAP = 200;

/** Scope for a role, or null when the role has no Site updates page. */
export function siteScopeFor(role: JwtPayload['role']): SiteUnitScope | null {
  // One shipped list (@shadhil/api-types SITE_PAGE_ROLES); the role-to-scope map
  // below stays local because it is about what the page SHOWS, not who may see it.
  if (!hasSitePage(role)) return null;
  if (role === 'ENGINEER') return 'ASSIGNED';
  if (role === 'MANAGER') return 'MANAGED';
  if (role === 'ADMIN' || role === 'OWNER') return 'ALL';
  return null;
}

/** The Unit filter that implements a scope for one actor. Pure, unit-tested. */
export function siteScopeWhere(scope: SiteUnitScope, actorId: string): Prisma.UnitWhereInput {
  switch (scope) {
    case 'ASSIGNED':
      return { assignedEngineerId: actorId };
    case 'MANAGED':
      // Two arms since 2026-11-30. The second one is the unassigned-villa gap:
      // a fresh phase has villas no engineer owns yet, and a manager who leads a
      // team on the project documents those too. Without it their site page was
      // empty until an admin did the assignment, which is the reverse of the
      // order the work happens in.
      return {
        OR: [
          {
            assignedEngineer: {
              teamMemberships: { some: { team: { managerId: actorId, deletedAt: null } } },
            },
          },
          {
            assignedEngineerId: null,
            phase: {
              project: {
                projectTeams: { some: { team: { managerId: actorId, deletedAt: null } } },
              },
            },
          },
        ],
      };
    case 'ALL':
      return {};
  }
}

@Injectable()
export class SiteUnitsService {
  constructor(@Inject(PrismaService) private readonly prismaService: PrismaService) {}

  async list(actor: JwtPayload, projectId: string): Promise<SiteUnitsResult> {
    const scope = siteScopeFor(actor.role);
    if (scope === null) {
      throw new ForbiddenException(
        `${actor.role} has no Site updates page. Ask an admin if you need site visibility.`,
      );
    }
    const where: Prisma.UnitWhereInput = {
      organizationId: actor.organizationId,
      phase: { projectId, project: { deletedAt: null } },
      ...siteScopeWhere(scope, actor.sub),
    };
    return withRlsContext(this.prismaService.$client, rlsContextFrom(actor), async (tx) => {
      const db = tx as unknown as PrismaClient;
      const [rows, total] = await Promise.all([
        db.unit.findMany({
          where,
          select: unitRowSelectFor(false),
          orderBy: [{ phaseId: 'asc' }, { unitNumber: 'asc' }],
          take: SITE_UNITS_CAP,
        }),
        db.unit.count({ where }),
      ]);
      const extras = await loadUnitUpdateExtras(
        db,
        rows.map((r) => r.id),
      );
      return {
        scope,
        canCapture: canCaptureMedia(actor.role),
        total,
        rows: rows.map((r) => toUnitRow(r, false, extrasFor(extras, r.id))),
      };
    });
  }
}
