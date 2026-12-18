// Leads service - REST surface for the Lead Inbox + state-machine guard.
//
// Scoping (per JWT):
//   - OWNER/ADMIN: all leads (after the model filter the RLS policies allow).
//   - MANAGER: leads where Lead.teamId matches the team they manage
//     (Team.managerId === actor.sub). Same trick users.service.ts uses -
//     the JWT teamId claim is unreliable for managers (seed keeps it null).
//   - TELECALLER/SALES_EXEC: leads where Lead.ownerId === actor.sub.
//
// Write paths (all inside `withRlsContext` so the AuditLog insert
// satisfies its RLS policy AND the actor's team is recorded for any
// future-team-scoped triggers):
//   - create: ManagerAssignmentRule stub - TELECALLER-actor creates land
//     on themselves; ADMIN/OWNER/MANAGER can pass ownerId in the DTO.
//     The full rule engine (Plan §18 T-ARM) is deferred; this stub is the
//     documented interim per DECISION-CHANGELOG.
//   - update: name/email/notes only (mutable fields per api-types/leads.ts).
//   - transition: state-machine guard + Lead.state write + AuditLog row.
//
// Reads use the bare client (the RLS policies on `lead` are owned by
// `shadhil_app` and need session vars set - but `tx.lead.findMany`
// inside withRlsContext works just as well). We use withRlsContext
// consistently for symmetry with the writes, even on reads.
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  withRlsContext,
  rlsContextFrom,
  Prisma,
  type PrismaClient,
  type Role,
} from '@shadhil/database';
import type { JwtPayload } from '@shadhil/auth';

import { PROJECT_ACTIVE, LEAD_IN_ACTIVE_PROJECT } from '../common/soft-delete-filters';
import { resolveLeadAudience } from '../common/lead-audience';
import { deriveWhatsAppReachability } from './whatsapp-reachability';
import { newestMarketingConsentRow } from '../customer-progress/site-update-consent';
import type {
  BulkDeleteLeadsResult,
  CreateLeadDto,
  LeadActivitiesResponse,
  LeadBudgetBand,
  LeadDetail,
  LeadFilterDto,
  LeadNoteColor,
  LeadStateTransitionDto,
  ReassignLeadDto,
  SetLeadCoOwnerDto,
  UpdateLeadDto,
} from '@shadhil/api-types';
// T-VISIT-CLOSE (2026-09-28): the shared "is this lead finished?" predicate and
// the cascade that closes its open visits. Importing the predicate (rather than
// re-listing WON/LOST/RNR here) keeps this in step with the exceptions inbox,
// which already excludes the same trio.
import { LEAD_ACTIVITIES_PAGE_SIZE, leadStateLabel } from '@shadhil/api-types';

import { PrismaService } from '../prisma/prisma.module';
import { NotificationsService } from '../notifications/notifications.service';
import { TeamAccessService } from '../teams/team-access.service';
// T-VISIT-CLOSE: closing visits is the visits module's concern, exposed as one
// shared helper so every "the deal settled" path agrees on what that means.
import { syncVisitsToLeadState } from '../visits/sync-visits-to-lead-state';
// T-E2b follow-up fix (2026-09-17): lead creation must persist phoneE164 so
// the WhatsApp inbound webhook's findUnique({ where: { phoneE164 } }) match can
// route a converted number's new messages into its lead chat panel / Message
// rows. Before this, converted leads had phoneE164 null/'' (phone-only), so
// post-convert inbound never matched → the lead's chat stayed empty.
import { leadPhoneColumns, phoneSearchTerms, toPhoneInput } from '@shadhil/api-types';
// 2026-12-11: CSV import/export. The row cap and the source enum come from the
// same api-types file the BFF validates against, so the two cannot disagree.
import {
  LEAD_IMPORT_MAX_ROWS,
  LEAD_OWNER_UNASSIGNED,
  LeadSourceSchema,
  type LeadImportResult,
} from '@shadhil/api-types';
import { parseCsv, toCsv } from './csv';

/**
 * Split the set-valued owner filter (2026-12-13) into the two things the query
 * builders can express: user ids for `in`, and a separate "owner is unassigned"
 * arm. `null` is never a member of an `in` list, so folding the UNASSIGNED
 * sentinel into the ids would silently drop every ownerless row - the exact
 * "a person plus nobody" combination this filter exists for.
 *
 * NOTE (2026-12-13): `Lead.ownerId` is currently NOT NULL (schema.prisma Lead),
 * so the unassigned arm legitimately matches zero rows today. It is still
 * emitted (rather than rejected) so the contract is correct the moment ownerless
 * leads become expressible; the caller sees an honest empty list, not a lie
 * about a filter that was silently ignored.
 */
function ownerFilterArms(
  ownerId: LeadFilterDto['ownerId'],
): { ids: string[]; includeUnassigned: boolean } | undefined {
  if (ownerId === undefined) return undefined;
  const values = Array.isArray(ownerId) ? ownerId : [ownerId];
  const ids = values.filter((v) => v !== LEAD_OWNER_UNASSIGNED);
  const includeUnassigned = values.includes(LEAD_OWNER_UNASSIGNED);
  if (ids.length === 0 && !includeUnassigned) return undefined;
  return { ids, includeUnassigned };
}

// 2026-12-11: the one predicate that decides whether a lead's phone, email and
// notes are projected. Lives in users/roles.ts so the API and the RLS policies
// cannot disagree about which roles may hold contact details.
import { canExportLeads, canImportLeads, canSeeLeadContactDetails } from '../users/roles';

import {
  decodeActivityCursor,
  encodeActivityCursor,
  recordLeadActivity,
  withDetail,
} from './lead-activity';
import { canRoleOwnState, canTransition, TELECALLER_WORKLOAD_STATES } from './leads.state-machine';
import {
  canUserBeAssignedTo,
  type AssignmentMode,
  type LeadAttributes,
  type ManagerAssignmentRule,
  type ResolverResult,
  type TargetUser,
  type Team,
} from './manager-assignment.engine';
import {
  FAIRNESS_WINDOW_DAYS,
  orderTeamsForRotation,
  pickAutoAssignCandidate,
  poolAcrossTeams,
  type AutoAssignCandidate,
} from './auto-assign.engine';

/**
 * T-TEAM-ROUND-ROBIN (2026-10-08): how auto-assign reached its decision, for the
 * audit log. `skipped` makes every bypassed team visible (never silent).
 */
// `type` (not `interface`) on purpose: it is written into AuditLog.after (JSON),
// and only type aliases get the implicit index signature Prisma's InputJsonValue needs.
export type AutoAssignRouting = {
  branch:
    | 'creating-team-off' // creating team has autoAssignLeads=false -> its manager
    | 'team-telecaller' // rotation picked an ON team -> its least-loaded telecaller
    | 'team-manager' // rotation picked an OFF team -> its manager
    | 'creating-team-fallback'; // no team could take it -> creating team's manager / rule chain
  chosenTeamId: string | null;
  previousLastAssignedAt: string | null;
  skipped: Array<{
    teamId: string;
    reason: 'no-telecallers' | 'at-capacity' | 'no-manager' | 'invalid-manager';
  }>;
};

type AutoAssignOutcome =
  | {
      kind: 'telecaller';
      userId: string;
      resolution: ResolverResult;
      ownerType: 'TELECALLER';
      routing: AutoAssignRouting;
    }
  | {
      kind: 'manager';
      userId: string;
      resolution: ResolverResult;
      ownerType: 'MANAGER';
      routing: AutoAssignRouting;
    }
  | { kind: 'fallback-to-engine'; routing: AutoAssignRouting };

export interface LeadRow {
  id: string;
  name: string;
  /**
   * Null for a role that may not hold a buyer's contact details (2026-12-11).
   * The value is dropped in the mapper, so a null here means the number never
   * reached the client - not that the lead has none.
   */
  phone: string | null;
  // T-NOTES (2026-11-27): the rep's free text about the buyer. It rides the
  // row because the inbox's Edit dialog seeds its textarea from the row it was
  // opened from - a dialog that seeded an empty note would clear a real one on
  // save.
  notes: string | null;
  // Same reason as `notes`: the inbox Edit dialog sends every field it renders,
  // so a row without the email would clear the lead's email on save. Optional
  // because only the LIST projection carries it; the transition/reassign
  // returns have no use for it.
  email?: string | null;
  // T-LEAD-BUDGET (2026-11-27): the band, for the inbox's edit dialog and a
  // future budget filter. Optional for the same reason as `email`: only the LIST
  // projection carries it today.
  budget?: LeadBudgetBand | null;
  // T-LEAD-NOTE-COLOR (2026-12-10): the flag on the notes. Optional for the same
  // reason as `email` - the inbox list shows it as a dot, the transition and
  // reassign paths have no use for it.
  noteColor?: LeadNoteColor;
  // CALL-BACK APPOINTMENT (2026-12-18): the promise the transition just stored, so
  // the panel can show "we will call at 6" without a second read. Optional for the
  // same reason as `email` and `budget` - only the transition return carries it; the
  // list projection never does (the dashboard lists follow-ups from its own
  // aggregate, not from a lead row).
  followUpAt?: string | null;
  status: string;
  source: string | null;
  ownerName: string | null;
  ownerId: string;
  // T-USER-LEADS (2026-09-24): the project label + slug ride the row so a
  // Project column and the per-row link into lead detail
  // (/projects/<slug>/leads/<id>) need no second request. `projectSlug` is
  // nullable in the type (it is the route key) even though Lead.projectId
  // is NOT NULL at the DB level - a lead whose project row is unreadable
  // must degrade to plain text rather than render a broken href.
  projectId: string | null;
  projectName: string | null;
  projectSlug: string | null;
  // autoplan 2026-09-07 (D16): the inbox's overdue-first sort needs the
  // creation timestamp (time-to-first-touch SLA, Decision 0.2). Additive,
  // non-breaking.
  createdAt: string;
  updatedAt: string;
}

/**
 * Richer lead shape returned by `createInTransaction()`. The
 * standard `LeadRow` is the list-page projection (subset of
 * fields). `createInTransaction()` returns the full persisted record
 * so callers (e.g. the WhatsApp convert flow) can use the new
 * lead's `phoneE164` to verify against the contact's phone, the
 * `teamId` for follow-up routing, the `state` for the UI's "what's
 * the new lead's state" hint, and the `createdAt` timestamp.
 */
export interface CreatedLead {
  id: string;
  name: string;
  phone: string;
  notes: string | null;
  // T-LEAD-BUDGET (2026-11-27)
  budget: LeadBudgetBand | null;
  phoneE164: string | null;
  state: string;
  source: string | null;
  ownerId: string;
  ownerName: string | null;
  teamId: string;
  // T-USER-LEADS: loaded by the create select so the returned LeadRow can
  // carry the project label + slug. Optional - the WhatsApp convert path
  // builds a CreatedLead from its own shape and has no project relation.
  project: { id: string; slug: string; name: string } | null;
  createdAt: Date;
  updatedAt: string;
}

/**
 * Result shape returned by `list()`. The page (apps/web/src/app/(app)/leads/page.tsx)
 * reads these exact fields - keep them in sync if you rename.
 *
 * `overdueCount` / `newTodayCount` (T-SRVPG, 2026-09-07): under server
 * pagination only the current page is loaded, so the summary line
 * ("N overdue · M new today") can no longer be computed from the rows
 * in the browser. The service returns the counts for the FULL filtered
 * set (not the page) so the summary stays correct across pages.
 */
export interface LeadListResult {
  rows: LeadRow[];
  total: number;
  overdueCount: number;
  newTodayCount: number;
}

/**
 * Per-option counts for the Lead Inbox filters (owner, 2026-12-13).
 *
 * `states` and `owners` are keyed the way the filter values are, `total` is the
 * current filter count, and `unassigned` is broken out because `null` cannot be
 * a key in a `Record<string, number>` map of owner ids.
 */
export interface LeadFacets {
  states: Record<string, number>;
  owners: Record<string, number>;
  unassigned: number;
  total: number;
}

@Injectable()
export class LeadsService {
  constructor(
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    // @Optional() (rule 7h): the notifications dep is best-effort. Existing
    // test factories construct LeadsService with one arg; making this
    // optional keeps them green. In production DI resolves it via the
    // @Global() NotificationsModule.
    @Optional()
    @Inject(NotificationsService)
    private readonly notifications?: NotificationsService,
  ) {}

  private readonly logger = new Logger(LeadsService.name);

  // T-TEAM-AUTHORITATIVE (2026-09-13): stateless helper, no DI needed -
  // instantiating directly avoids touching every existing test's
  // `new LeadsService(...)` constructor call.
  private readonly teamAccess = new TeamAccessService();

  private get client(): PrismaClient {
    return this.prismaService.$client;
  }

  /**
   * Resolve EVERY team a MANAGER leads (T-TEAM-AUTHORITATIVE, 2026-09-13:
   * one manager may now lead multiple teams - Decision Audit Trail #39).
   * Mirrors users.service.ts:list() - the JWT teamId claim is unreliable
   * (seed keeps it null) so we look up Team.managerId via
   * TeamAccessService rather than trusting the JWT. Returns [] for a
   * MANAGER with no team (config error, but we don't 500 on it), and for
   * ADMIN/OWNER (their lane is role-based, not team-based - RLS/service
   * checks for those roles never consult this).
   */
  private async managerTeamIds(tx: PrismaClient, actor: JwtPayload): Promise<string[]> {
    if (actor.role !== 'MANAGER') return [];
    return this.teamAccess.getManagedTeamIds(tx as never, actor.sub, actor.organizationId);
  }

  /**
   * Everything a MANAGER's read lane needs, resolved once: the teams they lead
   * and the user ids of those teams' ordinary members (2026-12-10).
   *
   * Kept in one place because three builders use it - the Prisma `where`, the
   * raw-SQL `WHERE`, and the dashboard's own `leadWhere` - and a manager whose
   * queue is wider in one of them reads as a broken screen in the other.
   */
  private async managerScope(
    tx: PrismaClient,
    actor: JwtPayload,
  ): Promise<{ teamIds: string[]; memberIds: string[] }> {
    const teamIds = await this.managerTeamIds(tx, actor);
    const memberIds = await this.teamAccess.getTeamMemberIds(
      tx as never,
      teamIds,
      actor.organizationId,
      actor.sub,
    );
    return { teamIds, memberIds };
  }

  /**
   * Every team a user can OWN a lead in: their TeamMember rows plus the teams
   * they lead.
   *
   * T-OWNER-TEAM (2026-12-04). `Team.managerId` is the ONLY link between a
   * manager and the team they lead - a manager is not a TeamMember of it. So
   * resolving "the target's team" from memberships alone returns nothing for
   * the most common reassign target (a manager), and the callers below fell
   * back to the lead's OLD team. The lead then belonged to a team whose
   * manager was somebody else: invisible in the new owner's queue, visible in
   * the previous manager's, and uneditable by the person who owns it.
   */
  private async ownedTeamIds(
    tx: PrismaClient,
    userId: string,
    organizationId: string,
  ): Promise<string[]> {
    const [memberships, managed] = await Promise.all([
      tx.teamMember.findMany({
        where: { userId, organizationId },
        orderBy: { assignedAt: 'asc' },
        select: { teamId: true },
      }),
      this.teamAccess.getManagedTeamIds(tx as never, userId, organizationId),
    ]);
    const ids: string[] = [];
    for (const id of [...managed, ...memberships.map((m) => m.teamId)]) {
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  /**
   * May this actor act on this lead at all (reassign, set a co-owner, edit)?
   *
   * ADMIN/OWNER always. A MANAGER may act on any lead in a team they lead, AND
   * on a lead they own or co-own whatever `teamId` it carries - which is
   * exactly what the RLS update policies admit (`lead_update_manager` for the
   * team lane, `lead_update_telecaller` for the owner/co-owner lane, which
   * includes MANAGER). Denying the owner lane here while the database allows
   * it is what made a manager-owned lead readable in the queue but impossible
   * to move.
   */
  private async canActOnLead(
    tx: PrismaClient,
    actor: JwtPayload,
    lead: { ownerId: string; coOwnerId?: string | null; teamId: string },
  ): Promise<boolean> {
    if (actor.role === 'ADMIN' || actor.role === 'OWNER') return true;
    if (actor.role !== 'MANAGER') return false;
    if (lead.ownerId === actor.sub || lead.coOwnerId === actor.sub) return true;
    const managedTeamIds = await this.managerTeamIds(tx, actor);
    return managedTeamIds.includes(lead.teamId);
  }

  /**
   * Build the Prisma `where` clause for the Lead list based on the
   * actor's role + the LeadFilterDto. Lives in one place so the role
   * scoping has a single source of truth and a single place to test.
   */
  private async listWhere(
    tx: PrismaClient,
    actor: JwtPayload,
    dto: LeadFilterDto,
  ): Promise<Record<string, unknown>> {
    const where: Record<string, unknown> = {};

    if (dto.state !== undefined) {
      where['state'] = Array.isArray(dto.state) ? { in: dto.state } : dto.state;
    }
    // OWNER FILTER (2026-12-13, set-valued). Pushed into `AND` rather than
    // assigned to `where['OR']`: search and linked-user already own that key
    // (see the comment below), and a third writer would silently clobber one
    // of them - the list would widen instead of narrowing.
    const ownerArms = ownerFilterArms(dto.ownerId);
    if (ownerArms !== undefined) {
      if (ownerArms.ids.length === 1 && !ownerArms.includeUnassigned) {
        // B2-owner-filter: a single owner keeps the plain equality predicate it
        // always had (the owner-ONLY contract, pinned by the test below). Only
        // two or more ids need `in`, and only the UNASSIGNED sentinel needs a
        // limb of its own.
        where['ownerId'] = ownerArms.ids[0];
      } else {
        const and = (where['AND'] as unknown[] | undefined) ?? [];
        if (ownerArms.ids.length === 0) {
          and.push({ ownerId: null });
        } else if (!ownerArms.includeUnassigned) {
          and.push({ ownerId: { in: ownerArms.ids } });
        } else {
          and.push({ OR: [{ ownerId: { in: ownerArms.ids } }, { ownerId: null }] });
        }
        where['AND'] = and;
      }
    }
    if (dto.teamId !== undefined) where['teamId'] = dto.teamId;
    // T-USER-LEADS (2026-09-24): "linked to this user" = owner OR co-owner.
    // Set as its own OR key rather than merging into `where['OR']` (the
    // search predicate below), because two assignments to the same key
    // silently clobber one another.
    if (dto.linkedUserId !== undefined) {
      where['OR'] = [{ ownerId: dto.linkedUserId }, { coOwnerId: dto.linkedUserId }];
    }
    // T-ProjectSwitch: filter by the active project (sidebar switcher
    // navigates via /[projectId]/... and every list page passes the id).
    if (dto.projectId !== undefined) where['projectId'] = dto.projectId;

    // T-DASH-NEWTODAY (2026-12-12): a half-open createdAt window, mirrored in
    // `listConditions` below. Both builders feed counts (the SQL one feeds
    // `total` / `overdueCount` / `newTodayCount`), so they must agree.
    if (dto.createdFrom !== undefined || dto.createdTo !== undefined) {
      where['createdAt'] = {
        ...(dto.createdFrom !== undefined ? { gte: new Date(dto.createdFrom) } : {}),
        ...(dto.createdTo !== undefined ? { lt: new Date(dto.createdTo) } : {}),
      };
    }

    // T-SOFT-DELETE (2026-10-01): a lead sitting on a soft-deleted project is
    // work on a project the org has removed, so it leaves the list too (product
    // decision: excluded from lists, counts and KPIs). To-one relation filter,
    // so it composes with the `OR` below without clobbering it.
    Object.assign(where, LEAD_IN_ACTIVE_PROJECT);

    if (dto.search !== undefined && dto.search.length > 0) {
      where['OR'] = [
        { name: { contains: dto.search, mode: 'insensitive' } },
        { phone: { contains: dto.search } },
      ];
    }

    // Role scoping AFTER the explicit filters, so admin/owner filters
    // (ownerId, teamId) aren't accidentally narrowed.
    if (actor.role === 'TELECALLER' || actor.role === 'SALES_EXEC') {
      where['ownerId'] = actor.sub;
    } else if (actor.role === 'MANAGER') {
      const { teamIds, memberIds } = await this.managerScope(tx as unknown as PrismaClient, actor);
      // A manager's queue is everything their team WORKS, not just what files
      // under their team (2026-12-10, owner):
      //   - leads held by the team (teamId in my teams),
      //   - leads owned or co-owned by one of my team's ordinary members, whatever
      //     team the row files under. The team column can legitimately disagree
      //     with the owner (a lead reassigned before T-OWNER-TEAM kept the old
      //     team, and a telecaller can create into another team), and in both
      //     cases the work belongs to somebody I manage,
      //   - anything I own or co-own myself.
      // The RLS select policy (lead_select_manager) carries the same limbs, so
      // this mirrors the database instead of hiding rows it would return.
      // `AND` (not `OR`) so the search/linkedUser/owner predicates above
      // survive. APPENDED, not assigned: the owner filter puts its arms in this
      // same array earlier, and overwriting it here would silently ignore the
      // manager's own owner selection.
      const managerAnd = (where['AND'] as unknown[] | undefined) ?? [];
      managerAnd.push({
        OR: [
          ...(teamIds.length > 0 ? [{ teamId: { in: teamIds } }] : []),
          ...(memberIds.length > 0
            ? [{ ownerId: { in: memberIds } }, { coOwnerId: { in: memberIds } }]
            : []),
          { ownerId: actor.sub },
          { coOwnerId: actor.sub },
        ],
      });
      where['AND'] = managerAnd;
    }
    // OWNER/ADMIN: no narrowing (RLS policies enforce cross-tenant
    // boundaries; role-scoping is the role lane only).

    return where;
  }

  /**
   * Build the SQL `WHERE` conditions for the Lead list, mirroring
   * `listWhere`'s role-scoping exactly. T-SRVPG (2026-09-07): the list
   * query moved to raw SQL because Prisma's typed `orderBy` cannot express
   * the overdue-first ordering (a CASE expression over `state` +
   * `createdAt`). The role-scoping logic is duplicated here (not derived
   * from the Prisma `where` object) because converting a Prisma where
   * object back to SQL is error-prone; keep the two in sync.
   */
  private async listConditions(
    tx: PrismaClient,
    actor: JwtPayload,
    dto: LeadFilterDto,
  ): Promise<Prisma.Sql[]> {
    const conditions: Prisma.Sql[] = [];

    if (dto.state !== undefined) {
      conditions.push(
        Array.isArray(dto.state)
          ? Prisma.sql`"state" IN (${Prisma.join(dto.state)})`
          : Prisma.sql`"state" = ${dto.state}`,
      );
    }
    if (dto.ownerId !== undefined) {
      // Set-valued sibling of listWhere's owner arm: repeated ids become an
      // `IN`, the UNASSIGNED sentinel becomes its own `IS NULL` limb inside the
      // same parenthesised group. `null` is never a member of `IN`, so folding
      // the sentinel in would drop every ownerless row.
      const ownerArms = ownerFilterArms(dto.ownerId);
      if (ownerArms !== undefined) {
        if (ownerArms.ids.length === 0) {
          conditions.push(Prisma.sql`"ownerId" IS NULL`);
        } else if (!ownerArms.includeUnassigned) {
          conditions.push(Prisma.sql`"ownerId" IN (${Prisma.join(ownerArms.ids)})`);
        } else {
          conditions.push(
            Prisma.sql`("ownerId" IN (${Prisma.join(ownerArms.ids)}) OR "ownerId" IS NULL)`,
          );
        }
      }
    }
    if (dto.teamId !== undefined) {
      conditions.push(Prisma.sql`"teamId" = ${dto.teamId}`);
    }
    if (dto.linkedUserId !== undefined) {
      // owner OR co-owner, in one parenthesised group so it ANDs correctly
      // with the other filters.
      conditions.push(
        Prisma.sql`("ownerId" = ${dto.linkedUserId} OR "coOwnerId" = ${dto.linkedUserId})`,
      );
    }
    if (dto.projectId !== undefined) {
      conditions.push(Prisma.sql`"projectId" = ${dto.projectId}`);
    }
    // T-DASH-NEWTODAY (2026-12-12): the caller's own day, half-open
    // [createdFrom, createdTo). Sits in `conditions`, so it narrows the ROWS
    // and the three counts identically - that is the whole point: the
    // dashboard's "New today" card and the list under it are one query.
    if (dto.createdFrom !== undefined) {
      conditions.push(Prisma.sql`"createdAt" >= ${new Date(dto.createdFrom)}`);
    }
    if (dto.createdTo !== undefined) {
      conditions.push(Prisma.sql`"createdAt" < ${new Date(dto.createdTo)}`);
    }

    // T-SOFT-DELETE (2026-10-01): exclude leads on a soft-deleted project.
    // This is the raw-SQL sibling of listWhere's LEAD_IN_ACTIVE_PROJECT - it
    // feeds the list rows AND every count below (total / overdue / newToday),
    // so the numbers and the rows agree. `list()` runs off THIS builder, not
    // listWhere, so the two must be changed together.
    conditions.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "Project" p WHERE p."id" = "Lead"."projectId" AND p."deletedAt" IS NULL)`,
    );

    if (dto.search !== undefined && dto.search.length > 0) {
      // 2026-11-22: a search term is NOT parsed as a phone number - "98" is a
      // keystroke, not a number, and refusing it would blank the list. The
      // digit run is matched raw, and when the term is a complete number its
      // canonical form is matched too, so typing 9876543210 finds the lead
      // stored as 919876543210. Both go through Prisma.sql placeholders.
      const terms = phoneSearchTerms(dto.search, { country: null });
      // 2026-12-11: a role that may not read a phone must not be able to probe
      // for one. Typing digits into the search box would otherwise answer
      // yes/no about a number that role is forbidden to hold.
      const phoneMatches = canSeeLeadContactDetails(actor.role as Role)
        ? terms.map((term) => Prisma.sql`"phone" ILIKE ${`%${escapeLike(term)}%`}`)
        : [];
      conditions.push(
        Prisma.sql`(
          "name" ILIKE ${`%${escapeLike(dto.search)}%`}
          ${phoneMatches.length > 0 ? Prisma.sql`OR ${Prisma.join(phoneMatches, ' OR ')}` : Prisma.empty}
        )`,
      );
    }

    // Role scoping AFTER the explicit filters (same order as listWhere).
    if (actor.role === 'TELECALLER' || actor.role === 'SALES_EXEC') {
      conditions.push(Prisma.sql`"ownerId" = ${actor.sub}`);
    } else if (actor.role === 'MANAGER') {
      const { teamIds, memberIds } = await this.managerScope(tx as unknown as PrismaClient, actor);
      // Same lane as listWhere (2026-12-10): the teams they lead, the leads
      // their team MEMBERS own or co-own whatever team the row files under, and
      // what the manager owns themselves. Keep the two builders in step -
      // `list()` reads THIS one, so a manager whose team member owns a lead on
      // another team's row would otherwise see an empty queue with a non-zero
      // KPI, or the reverse.
      const ownerArms = [
        Prisma.sql`"ownerId" = ${actor.sub}`,
        Prisma.sql`"coOwnerId" = ${actor.sub}`,
      ];
      if (memberIds.length > 0) {
        ownerArms.push(
          Prisma.sql`"ownerId" IN (${Prisma.join(memberIds)})`,
          Prisma.sql`"coOwnerId" IN (${Prisma.join(memberIds)})`,
        );
      }
      conditions.push(
        teamIds.length > 0
          ? Prisma.sql`("teamId" IN (${Prisma.join(teamIds)}) OR ${Prisma.join(ownerArms, ' OR ')})`
          : Prisma.sql`(${Prisma.join(ownerArms, ' OR ')})`,
      );
    }

    return conditions;
  }

  /**
   * Build the SQL `ORDER BY` clause for the Lead list. Default priority
   * buckets (Decision 0.2, refined 2026-09-12):
   *   0  OVERDUE   - state NEW AND created >30m ago (past the to-first-touch
   *                  SLA; unanswered NEW that need immediate attention)
   *   1  NEW       - state NEW but still within the 30m window (fresh)
   *   2  everything else
   * Within each bucket, MOST RECENT ACTIVITY first (`updatedAt DESC`).
   *
   * The tiebreaker is `updatedAt`, not `createdAt`: Decision 0.2 specifies
   * "to New -> Most recent activity" and the "Last Activity" column the
   * operator sorts by renders `updatedAt`. Sorting on `createdAt` meant a lead
   * worked five minutes ago could sit below one that had merely been created
   * more recently and never touched - the ordering contradicted the column
   * displayed next to it.
   *
   * `createdAt DESC` is kept as the final tiebreaker so the order stays
   * deterministic when two leads share an `updatedAt` (bulk imports and the
   * seed create many rows in the same millisecond), which is what keeps
   * server pagination from dropping or duplicating a row across pages.
   *
   * When the page passes `sortBy`/`sortDir` (server-side sort, T-SRVPG),
   * that column + direction wins instead. `sortBy` is whitelisted by the
   * DTO enum so it can never inject SQL.
   */
  private sortOrderSql(dto: LeadFilterDto): Prisma.Sql {
    if (dto.sortBy !== undefined) {
      const dir = dto.sortDir === 'asc' ? 'ASC' : 'DESC';
      // sortBy is a z.enum(['updatedAt','createdAt','name']) - safe to
      // interpolate as a column name.
      return Prisma.sql`"${Prisma.raw(dto.sortBy)}" ${Prisma.raw(dir)}`;
    }
    return Prisma.sql`
      (CASE
        WHEN "state"='NEW' AND "createdAt" <= now() - interval '30 minutes' THEN 0
        WHEN "state"='NEW' THEN 1
        ELSE 2
      END) ASC,
      "updatedAt" DESC,
      "createdAt" DESC
    `;
  }

  /**
   * GET /api/leads - the Lead Inbox. Returns the page-shaped result the
   * UI expects (rows + total + summary counts). Order (Decision 0.2):
   * overdue NEW leads first (unanswered >30m), then fresh NEW, then the
   * rest - each bucket MOST RECENT ACTIVITY first (`updatedAt DESC`, tie-broken
   * by `createdAt DESC`). When the page passes `sortBy`, that wins. Enforced
   * server-side so pagination returns a consistent order (T-SRVPG).
   *
   * `list` is the last method in this group, so the import/export methods added
   * 2026-12-11 sit between its docstring and its declaration.
   */
  /**
   * POST /api/leads/import - CSV import into one project (2026-12-11).
   *
   * One transaction per row, deliberately: a malformed phone on line 340 must
   * not throw away the 339 good leads above it, and it must not leave a partial
   * file behind either. The row cap exists because 1,000 rows is 1,000 round
   * trips inside one request.
   *
   * The owner is NOT taken from the file. RLS requires ownerId to differ from the
   * caller and teamId to be one of the project's teams, so the import files each
   * row into a team the project actually has and lets the ordinary create path
   * pick the telecaller. A file that names its owner would be a way to write into
   * someone else's queue.
   */
  async importLeads(
    actor: JwtPayload,
    projectId: string,
    csvText: string,
  ): Promise<LeadImportResult> {
    if (!canImportLeads(actor.role as Role)) {
      throw new ForbiddenException('Your role cannot import leads.');
    }

    const table = parseCsv(csvText);
    if (table.header.length === 0 || table.rows.length === 0) {
      throw new BadRequestException(
        'The file is empty. The first row must be a header, for example: name,phone',
      );
    }

    const missing = ['name', 'phone'].filter((name) => !table.header.includes(name));
    if (missing.length > 0) {
      throw new BadRequestException(
        `The file needs a ${missing.join(' and ')} column in its first row.`,
      );
    }

    if (table.rows.length > LEAD_IMPORT_MAX_ROWS) {
      throw new BadRequestException(
        `That file has ${table.rows.length} rows. Split it into files of ${LEAD_IMPORT_MAX_ROWS} or fewer.`,
      );
    }

    // Without a lane there is nowhere legal to put the rows, and the failure
    // would otherwise arrive as 1,000 identical policy errors.
    const lanes = await this.projectTeamLanes(actor, projectId);
    const teamId = lanes[0];
    if (teamId === undefined) {
      throw new BadRequestException(
        "This project has no telecaller on any of its teams. Add one to the project's team before importing.",
      );
    }

    const column = (row: string[], name: string): string => {
      const at = table.header.indexOf(name);
      return at === -1 ? '' : (row[at] ?? '').trim();
    };

    const errors: LeadImportResult['errors'] = [];
    let created = 0;
    let skipped = 0;

    for (const [offset, row] of table.rows.entries()) {
      // The header is line 1, so the first data row is line 2.
      const line = offset + 2;
      const name = column(row, 'name');
      const phone = column(row, 'phone');

      if (name === '' || phone === '') {
        skipped += 1;
        errors.push({ line, message: 'name and phone are both required' });
        continue;
      }

      const parsedSource = LeadSourceSchema.safeParse(column(row, 'source').toUpperCase());
      const email = column(row, 'email');
      const notes = column(row, 'notes');

      try {
        await this.create(actor, {
          name,
          phone,
          source: parsedSource.success ? parsedSource.data : 'OTHER',
          projectId,
          teamId,
          ...(email === '' ? {} : { email }),
          ...(notes === '' ? {} : { notes }),
        });
        created += 1;
      } catch (error) {
        skipped += 1;
        errors.push({
          line,
          message: error instanceof Error ? error.message : 'this row was rejected',
        });
      }
    }

    return { created, skipped, errors };
  }

  /**
   * GET /api/leads/export.csv - the visible leads with their phone numbers.
   *
   * Gated on `canExportLeads` rather than on the list projection: a marketing
   * manager may read leads, but the export column set includes the phone, which
   * is precisely what the role must never hold.
   *
   * RLS decides the rows, so this cannot widen anyone's visibility; the explicit
   * LIMIT is a guard against a 200k-row response, not a security boundary.
   */
  async exportLeadsCsv(actor: JwtPayload, projectId?: string): Promise<string> {
    if (!canExportLeads(actor.role as Role)) {
      throw new ForbiddenException('Lead export is limited to owner, admin and manager.');
    }

    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          name: string;
          phone: string;
          email: string | null;
          status: string;
          source: string;
          created_at: string;
        }>
      >(Prisma.sql`
        SELECT l."id",
               l."name",
               l."phone",
               l."email",
               l."state"::text AS status,
               l."source"::text AS source,
               l."createdAt"::text AS created_at
          FROM "Lead" l
         WHERE (${projectId ?? null}::text IS NULL OR l."projectId" = ${projectId ?? null}::text)
         ORDER BY l."createdAt" DESC
         LIMIT 5000
      `);

      return toCsv(
        ['id', 'name', 'phone', 'email', 'status', 'source', 'created_at'],
        rows.map((row) => [
          row.id,
          row.name,
          row.phone,
          row.email ?? '',
          row.status,
          row.source,
          row.created_at,
        ]),
      );
    });
  }

  /**
   * The teams that work a project, from the same SECURITY DEFINER helper the
   * marketing policies use. Empty when the project has no telecaller whose team
   * is linked to it, which is the one case an import cannot satisfy.
   */
  private async projectTeamLanes(actor: JwtPayload, projectId: string): Promise<string[]> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const rows = await tx.$queryRaw<Array<{ team_id: string }>>(
        Prisma.sql`SELECT DISTINCT team_id FROM marketing_project_telecallers(${projectId}::text)`,
      );
      return rows.map((row) => row.team_id);
    });
  }

  async list(actor: JwtPayload, dto: LeadFilterDto): Promise<LeadListResult> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      // 2026-12-11: a role without contact rights gets nulls in the projection.
      // Computed once per request, applied to every row below.
      const hidesContact = !canSeeLeadContactDetails(actor.role as Role);
      const conditions = await this.listConditions(tx as unknown as PrismaClient, actor, dto);
      const whereSql =
        conditions.length > 0
          ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
          : Prisma.empty;

      // T-DASH-NEWTODAY (2026-12-12): when the caller supplies its own day, the
      // nested "new today" clause must NOT narrow it back to the database's day
      // (UTC) - that is exactly the drift the window exists to remove, and in
      // IST it is 5h30m wide every morning.
      const newTodayFrom =
        dto.createdFrom !== undefined
          ? Prisma.sql`${new Date(dto.createdFrom)}`
          : Prisma.sql`date_trunc('day', now())`;

      const [rows, total, overdueCount, newTodayCount] = await Promise.all([
        tx.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
            SELECT "id", "name", "phone", "notes", "email", "budget", "state", "source", "ownerId",
              "createdAt", "updatedAt", "projectId",
              (SELECT "name" FROM "User" u WHERE u."id" = "Lead"."ownerId") AS "ownerName",
              -- T-USER-LEADS: the project label + slug ride the row so the
              -- Project column and the per-row link into lead detail
              -- (/projects/<slug>/leads/<id>) need no second request.
              (SELECT "name" FROM "Project" p WHERE p."id" = "Lead"."projectId") AS "projectName",
              (SELECT "slug" FROM "Project" p WHERE p."id" = "Lead"."projectId") AS "projectSlug"
            FROM "Lead"
            ${whereSql}
            ORDER BY
              ${this.sortOrderSql(dto)}
            LIMIT ${dto.limit} OFFSET ${dto.offset}
          `),
        tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
            SELECT COUNT(*) AS c FROM "Lead" ${whereSql}
          `),
        tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
            SELECT COUNT(*) AS c FROM "Lead"
            ${conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')} AND` : Prisma.sql`WHERE`}
              "state"='NEW' AND "createdAt" <= now() - interval '30 minutes'
          `),
        // newTodayCount: created since local midnight AND still NEW - the
        // SAME definition as the dashboard KPI and `isNewToday()`
        // (T-STATUS-ONE-TRUTH, 2026-09-28). Was a rolling 24h window, which
        // meant this line and the dashboard's "New today" counted different
        // populations for the same words.
        tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
            SELECT COUNT(*) AS c FROM "Lead"
            ${conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')} AND` : Prisma.sql`WHERE`}
              "state"='NEW' AND "createdAt" >= ${newTodayFrom}
          `),
      ]);

      return {
        total: Number(total[0]?.c ?? 0),
        overdueCount: Number(overdueCount[0]?.c ?? 0),
        newTodayCount: Number(newTodayCount[0]?.c ?? 0),
        rows: rows.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          phone: hidesContact ? null : (r.phone as string),
          notes: hidesContact ? null : ((r.notes as string | null) ?? null),
          email: hidesContact ? null : ((r.email as string | null) ?? null),
          budget: (r.budget as LeadBudgetBand | null) ?? null,
          status: r.state as string,
          source: (r.source as string | null) ?? null,
          ownerId: r.ownerId as string,
          ownerName: (r.ownerName as string | null) ?? null,
          projectId: (r.projectId as string | null) ?? null,
          projectName: (r.projectName as string | null) ?? null,
          projectSlug: (r.projectSlug as string | null) ?? null,
          createdAt: (r.createdAt as Date).toISOString(),
          updatedAt: (r.updatedAt as Date).toISOString(),
        })),
      };
    });
  }

  /**
   * GET /api/leads/badge?projectId= - count of NEW leads the actor can see
   * in the given project. Powers the sidebar "Leads" badge (autoplan
   * 2026-09-09): a lead leaves NEW the moment anyone works it, so the
   * badge naturally clears as leads get attention - no explicit
   * viewed-tracking needed.
   *
   * Role-scoped exactly like the list (TELECALLER/SALES_EXEC own leads,
   * MANAGER team, ADMIN/OWNER all) via the same `listConditions` helper.
   * Project-scoped via the `projectId` filter. Counts ALL NEW leads in the
   * project regardless of age (not just the last 24h).
   */
  async badgeCount(
    actor: JwtPayload,
    projectId: string | undefined,
  ): Promise<{ newLeads: number }> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const conditions = await this.listConditions(tx as unknown as PrismaClient, actor, {
        projectId,
      } as LeadFilterDto);
      conditions.push(Prisma.sql`"state" = 'NEW'`);
      const whereSql =
        conditions.length > 0
          ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
          : Prisma.empty;

      const [count] = await tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
          SELECT COUNT(*) AS c FROM "Lead" ${whereSql}
        `);
      return { newLeads: Number(count?.c ?? 0) };
    });
  }

  /**
   * GET /api/leads/facets - how many leads sit behind each filter option.
   *
   * Owner, 2026-12-13: "show the count in the filter options". A count nobody
   * can act on is a number; a count on the option itself answers the question
   * the operator is actually asking - "is there anything in Won before I spend a
   * click finding out it is empty".
   *
   * Facet semantics, not a naive per-option count:
   *   - `states` ignores the STATE filter but keeps the owner filter and the
   *     search, so switching status shows what that status would return.
   *   - `owners` ignores the OWNER filter but keeps status and search.
   *   - `total` is the current filter with nothing dropped.
   * Each number is therefore a preview of the result of clicking that option,
   * which is the only reading that stays true while other filters are on.
   *
   * Runs inside withRlsContext with the SAME `listConditions` builder as the
   * list, so a count can never advertise a lead the actor is not allowed to see.
   */
  async facets(actor: JwtPayload, dto: LeadFilterDto): Promise<LeadFacets> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const client = tx as unknown as PrismaClient;

      const countWhere = async (without: Partial<LeadFilterDto>): Promise<Prisma.Sql> => {
        const conditions = await this.listConditions(client, actor, {
          ...dto,
          ...without,
        } as LeadFilterDto);
        return conditions.length > 0
          ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
          : Prisma.empty;
      };

      const groupBy = async (
        column: 'state' | 'ownerId',
        without: Partial<LeadFilterDto>,
      ): Promise<Map<string, number>> => {
        const whereSql = await countWhere(without);
        const rows = await tx.$queryRaw<Array<{ key: string | null; c: bigint }>>(
          Prisma.sql`
            SELECT "${Prisma.raw(column)}" AS key, COUNT(*) AS c
            FROM "Lead"
            ${whereSql}
            GROUP BY "${Prisma.raw(column)}"
          `,
        );
        return new Map(rows.map((row) => [row.key ?? 'UNASSIGNED', Number(row.c)]));
      };

      const [stateRows, ownerRows, totalWhere] = await Promise.all([
        groupBy('state', { state: undefined }),
        groupBy('ownerId', { ownerId: undefined }),
        countWhere({}),
      ]);

      const [totalRow] = await tx.$queryRaw<Array<{ c: bigint }>>(
        Prisma.sql`SELECT COUNT(*) AS c FROM "Lead" ${totalWhere}`,
      );

      const states: Record<string, number> = {};
      for (const [key, count] of stateRows) states[key] = count;
      const owners: Record<string, number> = {};
      for (const [key, count] of ownerRows) {
        if (key !== 'UNASSIGNED') owners[key] = count;
      }

      return {
        states,
        owners,
        unassigned: ownerRows.get('UNASSIGNED') ?? 0,
        total: Number(totalRow?.c ?? 0),
      };
    });
  }

  /**
   * GET /api/leads/:id - full lead detail row (Lead Detail page, Wireframe #5).
   *
   * Runs inside withRlsContext so the actor's role/team scoping applies
   * (the same RLS policies that gate the inbox). A lead the actor cannot
   * see, or that does not exist, surfaces as a typed 404 (RLS-silent-zero
   * and missing row are indistinguishable to the caller - both are "not
   * found" for this actor).
   */
  async findOne(actor: JwtPayload, leadId: string): Promise<LeadDetail> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      // 2026-12-11: same predicate as the list. A role without contact rights
      // gets nulls for phone, email, notes and the consent note, and no WhatsApp
      // reachability string that could echo the number back.
      const hidesContact = !canSeeLeadContactDetails(actor.role as Role);
      const row = await tx.lead.findUnique({
        where: { id: leadId },
        select: {
          id: true,
          name: true,
          phone: true,
          notes: true,
          email: true,
          budget: true,
          noteColor: true,
          source: true,
          state: true,
          ownerId: true,
          ownerType: true,
          coOwnerId: true,
          teamId: true,
          projectId: true,
          // Call-back appointment (2026-12-18): the detail page shows it, and the
          // transition that sets it is the only writer.
          followUpAt: true,
          createdAt: true,
          updatedAt: true,
          owner: { select: { name: true } },
          coOwner: { select: { name: true } },
        },
      });
      if (row === null) {
        throw new NotFoundException(`Lead ${leadId} not found`);
      }
      // The newest MARKETING row on the consent ledger: the same read the
      // site-update send decision makes, so the panel and the sender cannot
      // disagree about whether this buyer opted in.
      const consent = await newestMarketingConsentRow(tx, leadId);
      return {
        id: row.id,
        name: row.name,
        phone: hidesContact ? null : row.phone,
        email: hidesContact ? null : row.email,
        notes: hidesContact ? null : row.notes,
        budget: row.budget,
        noteColor: row.noteColor,
        source: row.source,
        status: row.state,
        ownerId: row.ownerId,
        ownerName: row.owner?.name ?? null,
        ownerType: row.ownerType,
        coOwnerId: row.coOwnerId,
        coOwnerName: row.coOwner?.name ?? null,
        teamId: row.teamId,
        projectId: row.projectId,
        followUpAt: row.followUpAt === null ? null : row.followUpAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        marketingConsent: consent === null ? 'never-asked' : consent.granted ? 'granted' : 'denied',
        marketingConsentAt: consent?.grantedAt.toISOString() ?? null,
        marketingConsentSource: consent?.source ?? null,
        // The note is free text a rep typed; it can carry a number.
        marketingConsentNote: hidesContact ? null : (consent?.note ?? null),
        // Evidence, not a check: the Cloud API cannot answer "is this number
        // on WhatsApp" before a send, so this says what we actually know.
        // A role without contact rights gets the honest UNKNOWN with no detail
        // string, because the detail is derived FROM the number.
        whatsapp: hidesContact
          ? ({ state: 'UNKNOWN', detail: null } as const)
          : await deriveWhatsAppReachability(tx as unknown as PrismaClient, leadId),
      };
    });
  }

  /**
   * GET /api/leads/:id/activities - the lead's timeline (oldest → newest).
   *
   * Verifies the lead exists (and is visible to the actor) first, then
   * returns the Activity rows with the acting user's name joined in so
   * the UI can render "First call (Asha)" per Wireframe #5. Same RLS
   * scoping as findOne.
   */
  async activities(
    actor: JwtPayload,
    leadId: string,
    opts: { cursor?: string; limit?: number } = {},
  ): Promise<LeadActivitiesResponse> {
    const limit = opts.limit ?? LEAD_ACTIVITIES_PAGE_SIZE;
    const before = opts.cursor === undefined ? null : decodeActivityCursor(opts.cursor);
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const lead = await tx.lead.findUnique({
        where: { id: leadId },
        select: { id: true },
      });
      if (lead === null) {
        throw new NotFoundException(`Lead ${leadId} not found`);
      }
      const rows = await tx.activity.findMany({
        where:
          before === null
            ? { leadId }
            : {
                leadId,
                OR: [
                  { createdAt: { lt: before.createdAt } },
                  { createdAt: before.createdAt, id: { lt: before.id } },
                ],
              },
        // Newest first so `take` keeps the newest page; one extra row detects
        // whether anything older exists. Flipped to oldest-first below.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: {
          id: true,
          type: true,
          body: true,
          createdAt: true,
          user: { select: { name: true } },
        },
      });
      const page = rows.slice(0, limit);
      const oldest = page[page.length - 1];
      const nextCursor =
        rows.length > limit && oldest !== undefined
          ? encodeActivityCursor(oldest.createdAt, oldest.id)
          : null;
      const items = page.reverse().map((a) => ({
        id: a.id,
        type: a.type,
        body: a.body,
        createdAt: a.createdAt.toISOString(),
        userName: a.user?.name ?? null,
      }));
      return { items, nextCursor };
    });
  }

  /**
   * POST /api/leads - create a new lead.
   *
   * Owner assignment runs through the ManagerAssignmentRule engine
   * (manager-assignment.engine.ts). The engine evaluates in this order:
   *   1. Active rules for the team, sorted by (priority ASC,
   *      createdAt ASC) - first matching rule wins.
   *   2. Team.defaultAssigneeId fallback (deferred - column ships in
   *      a future migration; today step 2 is a no-op).
   *   3. Neither matched → unassigned (ownerId=null). The service
   *      is responsible for firing notification trigger #1 to the
   *      team manager (deferred - the notifications module ships
   *      in Phase 5; today the audit log records the unassigned
   *      state).
   *
   * ADMIN/MANAGER targets are rejected by the engine (they don't
   * own leads directly). If the only matching rule points at an
   * ADMIN, the engine falls through to the next rule / fallback /
   * unassigned.
   *
   * Reference: Plan §18 (D2 ratified 2026-08-31, D3 manual-reassign
   * bypass); see T-ARM in the open-tasks tracker.
   */
  async create(actor: JwtPayload, dto: CreateLeadDto): Promise<LeadRow> {
    // Public path: open the RLS transaction ourselves, then run the
    // create logic. Returns LeadRow (the list-page projection).
    const created = await withRlsContext(this.client, rlsContextFrom(actor), (tx) =>
      this._createWithClient(actor, dto, tx as unknown as PrismaClient),
    );
    // Notify the assigned owner that a new lead landed in their queue, and
    // their managers that their team just got work (2026-12-10). A manager
    // asked to "monitor everything their telecaller does" cannot see a new lead
    // appear otherwise.
    this.emitBestEffort(created.ownerId, {
      type: 'lead.created',
      title: 'New lead assigned',
      body: `${created.name} was assigned to you.`,
      leadId: created.id,
    });
    void this.announceToSupervisors(actor, created.id, [created.ownerId], {
      type: 'lead.created',
      title: `New lead for your team: ${created.name}`,
      body: `${created.name} was assigned and is waiting for first contact.`,
    });
    // Also notify the creator (when they're not the assigned owner) so the
    // acting user sees the result of their own create. Both get a bell row.
    if (actor.sub !== created.ownerId) {
      this.emitBestEffort(actor.sub, {
        type: 'lead.created',
        title: 'Lead created',
        body: `${created.name} was created.`,
        leadId: created.id,
      });
    }
    return {
      id: created.id,
      name: created.name,
      phone: created.phone,
      notes: created.notes,
      budget: created.budget,
      status: created.state,
      source: created.source,
      ownerId: created.ownerId,
      ownerName: created.ownerName,
      projectId: created.project?.id ?? null,
      projectName: created.project?.name ?? null,
      projectSlug: created.project?.slug ?? null,
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt,
    };
  }

  /**
   * T-E2b follow-up (2026-09-05): richer return + transaction
   * override for the WhatsApp convert flow.
   *
   * Accepts a `clientOverride` so the call can run inside a
   * caller-owned transaction (the convert flow opens a tx
   * with withRlsContext(actor) and needs the Lead insert +
   * WhatsappUnknownContact update to commit atomically).
   *
   * Note: the `clientOverride` is expected to ALREADY have the
   * RLS context set (i.e. it's a tx client from a parent
   * withRlsContext block). The caller is responsible for opening
   * the transaction and setting the GUCs - we don't open a nested
   * transaction here because Prisma 7's pg driver adapter
   * doesn't support `$transaction` on a transaction client.
   *
   * Returns the full `CreatedLead` (phoneE164, state, teamId,
   * createdAt) so the convert flow can render the new Lead's
   * state in the response without a re-query.
   */
  async createInTransaction(
    actor: JwtPayload,
    dto: CreateLeadDto,
    clientOverride: PrismaClient,
  ): Promise<CreatedLead> {
    return this._createWithClient(actor, dto, clientOverride);
  }

  /**
   * Internal helper. Pure async - does NOT open a transaction.
   * Caller must have already set up the RLS context (either by
   * passing the tx client from a parent withRlsContext, or by
   * being the bare prisma client and using the public create()
   * wrapper which opens the tx for you).
   *
   * We pull team/rules/team-default-lookup OUT of the inner
   * transaction (steps 1-4) because those reads are fine on the
   * bare client; the only writes (Lead create + audit log) are
   * inside the inner withRlsContext, which we open here using
   * the supplied `client`.
   *
   * Actually - we run EVERYTHING in one withRlsContext block
   * because the engine's team/rule reads are gated by RLS, and
   * partial reads outside the tx would fail. So if
   * `client` is a tx, opening another tx via `withRlsContext`
   * would nest. To avoid the nesting problem, we accept a
   * `client` that's expected to ALREADY have RLS set, and skip
   * the SET LOCAL by detecting whether the client is the bare
   * one. Concretely: the public create() wraps a fresh
   * withRlsContext, then calls _createWithClient(actor, dto, tx).
   * The tx already has app.user_role=actor.role set; _createWithClient
   * just runs the queries against that tx.
   *
   * To make this work for BOTH the public create() (where we own
   * the tx) and createInTransaction() (where the caller owns the
   * tx), _createWithClient always uses the client as-is. The
   * public create() therefore does a TWO-LEVEL withRlsContext:
   * the outer one sets the GUCs and the inner one is a no-op
   * tx-wrap on the tx client (which IS supported by Prisma 7 if
   * the inner is a savepoint, or - for the pg adapter - might
   * require a workaround).
   *
   * The cleanest path: split this into two helpers - one for the
   * "I own the transaction" case, one for the "I have a tx
   * already" case - and have each open the correct number of
   * transactions.
   */
  private async _createWithClient(
    actor: JwtPayload,
    dto: CreateLeadDto,
    client: PrismaClient,
  ): Promise<CreatedLead> {
    // Steps 1-4: read team + rules (these run inside the tx so the
    // RLS context is active). The engine reads via `client` which
    // is the tx client when called from createInTransaction.
    //
    // T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): `actor.teamId`
    // (the JWT claim) is gone - TELECALLER/SALES_EXEC resolve their team
    // via their own TeamMember rows now, mirroring the MANAGER branch
    // below: `dto.teamId` picks one explicitly (validated against their
    // own memberships - lead_insert_telecaller's RLS policy enforces the
    // same EXISTS(TeamMember) check as a second wall).
    //
    // 2026-11-07 (product decision): an omitted teamId now defaults to the
    // NEWEST membership, matching every display surface
    // (resolveDisplayTeamId). It used to be the OLDEST, so a telecaller on two
    // teams saw Team B on their profile while their new leads landed in Team A -
    // a silent mismatch nobody had decided. The tie-break on teamId is not
    // cosmetic: `assignedAt` defaults to now(), evaluated once per TRANSACTION,
    // so a bulk membership insert can share a timestamp and a single sort key
    // would pick arbitrarily between requests.
    let teamId: string | null = null;
    if (actor.role === 'TELECALLER' || actor.role === 'SALES_EXEC') {
      const memberships = await client.teamMember.findMany({
        where: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          // T-TEAM-LEADS-CLOSED (2026-12-04): a switched-off team is not a
          // destination, so it is not a default either. Filtering here keeps
          // `memberTeamIds[0]` from silently picking a closed team.
          team: { acceptsLeads: true },
        },
        orderBy: [{ assignedAt: 'desc' }, { teamId: 'asc' }],
        select: { teamId: true },
      });
      const memberTeamIds = memberships.map((m) => m.teamId);
      if (dto.teamId !== undefined) {
        if (!memberTeamIds.includes(dto.teamId)) {
          throw new ForbiddenException(
            'You are not a member of the requested team - cannot create lead there',
          );
        }
        teamId = dto.teamId;
      } else {
        teamId = memberTeamIds[0] ?? null;
      }
      if (teamId === null) {
        throw new ForbiddenException('You are not on any team - cannot create lead');
      }
    } else if (actor.role === 'MANAGER') {
      // T-TEAM-AUTHORITATIVE (2026-09-13): a manager may lead multiple
      // teams. `dto.teamId` lets them pick one explicitly; when omitted,
      // default to the FIRST (oldest) team they manage - deterministic
      // and unchanged behavior for the common single-team-manager case.
      // A team picker in the create-lead UI for multi-team managers is
      // follow-up scope (not part of this cutover).
      const managedTeamIds = await this.managerTeamIds(client, actor);
      if (managedTeamIds.length === 0) {
        throw new ForbiddenException('You do not manage any team - cannot create lead');
      }
      if (dto.teamId !== undefined) {
        if (!managedTeamIds.includes(dto.teamId)) {
          throw new ForbiddenException(
            'You do not manage the requested team - cannot create lead there',
          );
        }
        teamId = dto.teamId;
      } else {
        const team = await client.team.findFirst({
          // Default to the oldest team they lead that still takes leads; a
          // closed team only lands here through `managedTeamIds[0]` when every
          // team they lead is closed, and the guard below then refuses.
          where: { id: { in: managedTeamIds }, acceptsLeads: true },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        teamId = team?.id ?? managedTeamIds[0]!;
      }
    }
    // T-TEAM-ROUND-ROBIN follow-up (2026-10-08): an ADMIN/OWNER carries no team,
    // and the create form has no team picker for them, so they used to ALWAYS
    // fall through to the oldest team below - every lead they created landed on
    // that one team's manager. Rotate instead: take the next team in the
    // project's round-robin. Skipped when the admin names a team or an owner
    // (explicit choices must not burn a turn).
    let teamPickedByRotation = false;
    if (
      teamId === null &&
      dto.teamId === undefined &&
      dto.assignedOwnerId === undefined &&
      (actor.role === 'ADMIN' || actor.role === 'OWNER')
    ) {
      const rotated = await this.pickRotationTeamId(client, actor, dto.projectId);
      if (rotated !== null) {
        teamId = rotated;
        teamPickedByRotation = true;
      }
    }
    if (teamId === null && dto.teamId !== undefined) {
      // ADMIN/OWNER explicit team pick (DESIGN.md §3: "admin-created leads
      // can be assigned to any team").
      const chosen = await client.team.findUnique({
        where: { id: dto.teamId },
        select: { id: true, name: true, acceptsLeads: true },
      });
      if (chosen === null) {
        throw new BadRequestException(`Team ${dto.teamId} not found`);
      }
      // T-TEAM-LEADS-CLOSED (2026-12-04): the team-level switch means exactly
      // what it says - nobody assigns a lead here, including an admin.
      if (chosen.acceptsLeads === false) {
        throw new BadRequestException(
          `${chosen.name} is switched off for lead assignment. Turn it back on from Teams, or pick another team.`,
        );
      }
      teamId = chosen.id;
    }
    if (teamId === null) {
      // ADMIN/OWNER carry no teamId on the JWT (seed keeps it null), but
      // Lead.teamId is NOT NULL. DESIGN.md §3: "admin-created leads can be
      // assigned to any team." Resolve the DEFAULT team (oldest first -
      // the seeded primary team) so a teamless admin/owner can create a
      // lead; the manager-assignment engine then routes the owner within
      // that team. Mirrors pickDefaultProject() (oldest-first default).
      const defaultTeam = await client.team.findFirst({
        // Only a team that accepts leads can be the default destination.
        where: { acceptsLeads: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (defaultTeam === null) {
        throw new BadRequestException(
          'No team accepts leads - switch a team on (or create one) before creating leads',
        );
      }
      teamId = defaultTeam.id;
    }

    const ruleRows = await client.managerAssignmentRule.findMany({
      where: { teamId, active: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        teamId: true,
        source: true,
        priority: true,
        projectId: true,
        phaseId: true,
        language: true,
        region: true,
        targetUserId: true,
        active: true,
        createdAt: true,
      },
    });
    const rules: ManagerAssignmentRule[] = ruleRows;

    const teamRow = await client.team.findUnique({
      where: { id: teamId },
      // T-AUTOASSIGN (2026-09-17): read the routing flag + manager for the
      // manager-owner path. `managerId` is nullable (a team can be managerless).
      select: {
        id: true,
        defaultAssigneeId: true,
        autoAssignLeads: true,
        managerId: true,
      },
    });
    const teamForEngine: Team = {
      id: teamId,
      defaultAssigneeId: teamRow?.defaultAssigneeId ?? null,
    };

    // T-AUTOASSIGN (2026-09-17): resolve the new lead's owner. Two new routing
    // paths, decided by the team's flag, both running BEFORE the rule-chain
    // engine so an auto-assign team never falls through to the deterministic
    // rule chain for an eligible pool:
    //
    //   autoAssignLeads = true
    //     Route across ALL teams linked to the lead's project (ProjectTeam),
    //     to the least-loaded TELECALLER by (openLeads / weight). TELECALLERS
    //     ONLY (fixed 2026-09-28; a NEW lead is telecaller work per plan §3) -
    //     when no telecaller is eligible the lead goes to this team's MANAGER
    //     as a pending handoff, never to a sales exec. ownerId = the pick,
    //     ownerType = TELECALLER (or MANAGER on the handoff).
    //
    //   autoAssignLeads = false (and the team has a manager)
    //     The lead lands owned by this team's MANAGER (pending state,
    //     ownerType = MANAGER). The manager hands off by reassigning to a
    //     specific telecaller. Owner stays the manager until handoff.
    //
    // When auto-assign can't route (no eligible pool, or managerless team),
    // fall back to the existing ManagerAssignmentRule chain + team default +
    // actor fallback exactly as before.
    //
    // T-TEAM-ROUND-ROBIN (2026-10-08): resolveAutoAssign now has SIDE EFFECTS
    // (advisory lock + round-robin cursor advance), so it must only run when its
    // result will actually be used. Staff self-assign and an explicit
    // `assignedOwnerId` pick both bypass auto-assign below; running it for them
    // would burn a team's turn for a lead it never receives.
    const autoAssignWillApply =
      actor.role !== 'TELECALLER' &&
      actor.role !== 'SALES_EXEC' &&
      dto.assignedOwnerId === undefined;
    const autoAssign =
      teamRow && autoAssignWillApply
        ? await this.resolveAutoAssign(client, actor, teamRow, dto)
        : null;
    const autoRouting: AutoAssignRouting | null = autoAssign?.routing ?? null;
    const autoOwner =
      autoAssign !== null && autoAssign.kind !== 'fallback-to-engine' ? autoAssign : null;

    const resolveTarget = async (userId: string): Promise<TargetUser | null> => {
      // T-ORG-EXPLICIT: `User` has no RLS and the id comes from a
      // ManagerAssignmentRule / Team.defaultAssigneeId - neither of which is
      // org-checked here. Scope the lookup so a stale or cross-org id can never
      // become a lead's assignee.
      const u = await client.user.findFirst({
        where: { id: userId, organizationId: actor.organizationId },
        select: { id: true, role: true },
      });
      return u === null ? null : { id: u.id, role: u.role as TargetUser['role'] };
    };

    // Owner resolution for a NEW lead. Role-gated per the create-flow rule:
    //   - TELECALLER / SALES_EXEC always self-assign (ownerId = actor.sub).
    //     They may NOT pick another owner (dto.assignedOwnerId is rejected);
    //     skipping the engine/auto-assign/rules entirely keeps this a hard
    //     guarantee, not a fallback-only behavior.
    //   - MANAGER / ADMIN / OWNER may pick an owner via `assignedOwnerId`
    //     (the UI renders a combobox of assignable staff). When omitted they
    //     fall through to auto-assign / the rule engine as before.
    let ownerId: string;
    // resolution is assigned in every branch below before line 970 reads it;
    // the assignedOwnerId branch intentionally sets it null (forced-override),
    // so there is no need for (and no read of) a null initializer here.
    let resolution: ResolverResult | null;
    const isStaffSelfAssign = actor.role === 'TELECALLER' || actor.role === 'SALES_EXEC';

    if (isStaffSelfAssign) {
      // Hard self-assign: ignore any client-supplied owner override.
      ownerId = actor.sub;
      resolution = { kind: 'fallback', userId: actor.sub };
    } else if (dto.assignedOwnerId !== undefined) {
      // MANAGER/ADMIN/OWNER explicit pick. Validate the target exists in
      // this org AND can own a lead. TELECALLER/SALES_EXEC own directly;
      // MANAGER can own (the auto-assign `manager-owner` path creates
      // manager-owned pending leads, and reassign permits managers as
      // targets) - matches reassign's rule. ADMIN/OWNER never own leads.
      const target = await resolveTarget(dto.assignedOwnerId);
      if (target === null) {
        throw new BadRequestException(
          `assignedOwnerId ${dto.assignedOwnerId} not found in your organization`,
        );
      }
      const isManager = target.role === 'MANAGER';
      if (!isManager && !canUserBeAssignedTo(target)) {
        throw new BadRequestException(
          'assignedOwnerId must be a TELECALLER, SALES_EXEC, or MANAGER user (leads cannot be owned by ADMIN/OWNER)',
        );
      }
      ownerId = dto.assignedOwnerId;
      resolution = null; // forced-override path (audit logs this)
      // T-OWNER-TEAM (2026-12-04): a lead owned by a MANAGER must sit on a team
      // that manager LEADS. A manager is not a TeamMember of their own team, so
      // the team resolution above (memberships / rotation / oldest default) had
      // no way to land here, and the lead went to whichever team came first:
      // owned by this manager, visible only in somebody else's queue.
      if (isManager) {
        const ownedTeams = await this.ownedTeamIds(client, ownerId, actor.organizationId);
        if (ownedTeams.length > 0) teamId = ownedTeams[0]!;
      }
    } else if (autoOwner !== null) {
      ownerId = autoOwner.userId;
      resolution = autoOwner.resolution;
    } else {
      const leadAttrs: LeadAttributes = {
        source: dto.source,
        // T-LEAD-PROJECT-REQUIRED: required by the DTO and NOT NULL in the DB.
        projectId: dto.projectId,
      };

      resolution = await this.resolveOwnerFromEngine(
        rules,
        teamForEngine,
        leadAttrs,
        resolveTarget,
        actor.sub,
        // A NEW lead is telecaller-owned (plan §3): the rule chain and the team
        // default may only auto-pick a TELECALLER here, so an exec configured as
        // a rule target / team default can no longer take first touch.
        'new-lead',
      );

      ownerId = resolution.userId;
    }

    // Steps 5+: write Lead + audit log. The `client` is already a
    // tx with RLS context set, so we use it directly - no inner
    // withRlsContext wrapper.
    // T-PHONE-PER-ORG (2026-11-19): the unique index is
    // (organizationId, phone), so this check is scoped to the actor's org and
    // the message says so. A lead with the same number in ANOTHER org is not a
    // conflict - that is a different builder's customer.
    // 2026-11-22: one parse feeds both the duplicate check and the two phone
    // columns. The check keys on phoneE164 (the canonical column); `phone` is
    // kept in the OR so rows written before the backfill still match.
    const phoneColumns = leadPhoneColumns(toPhoneInput(dto.phone, dto.phoneCountry));
    const existing = await client.lead.findFirst({
      where: {
        organizationId: actor.organizationId,
        projectId: dto.projectId,
        OR: [{ phoneE164: phoneColumns.phoneE164 }, { phone: phoneColumns.phone }],
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new BadRequestException(
        `Lead with phone ${dto.phone} already exists in this organization`,
      );
    }

    // T-LEAD-PROJECT-REQUIRED (2026-09-16): validate the project BEFORE the
    // insert. `Lead.projectId` is NOT NULL with a RESTRICT FK, so an unknown or
    // other-org id would otherwise surface as a raw FK violation - a 500 for what
    // is plainly a bad request. Same "validate, don't rely on the constraint"
    // pattern as the org checks elsewhere: the constraint is the backstop, the
    // 400 is the contract.
    const project = await client.project.findFirst({
      where: { id: dto.projectId, organizationId: actor.organizationId, ...PROJECT_ACTIVE },
      select: { id: true },
    });
    if (project === null) {
      throw new BadRequestException(`Project ${dto.projectId} not found in your organization`);
    }

    const created = await client.lead.create({
      data: {
        name: dto.name,
        // Both columns, one parse. The webhook looks leads up by phoneE164,
        // so a row written with `phone` alone is invisible to inbound
        // routing - that was the 2026-09-17 fix, and this keeps it true for
        // numbers that are not Indian.
        ...phoneColumns,
        email: dto.email && dto.email.trim().length > 0 ? dto.email : null,
        // T-NOTES (2026-11-27): this was accepted by the DTO and dropped on
        // the floor because the column did not exist.
        notes: dto.notes && dto.notes.trim().length > 0 ? dto.notes : null,
        // T-LEAD-BUDGET (2026-11-27): omitted means nobody asked.
        budget: dto.budget ?? null,
        source: dto.source,
        // T-LEAD-PROJECT-REQUIRED (2026-09-16): this was `dto.projectId ?? null`,
        // which is exactly how project-less leads were created. The DTO requires
        // it now and the column is NOT NULL, so use it as given - no fallback.
        projectId: dto.projectId,
        ownerId: ownerId,
        // T-AUTOASSIGN (2026-09-17): the ownerType must reflect the OWNER's
        // role, not the creator's. Before this the lead always reported the
        // actor's role (ownerTypeForRole(actor.role)); the auto-assign paths
        // can set an owner who is NOT the actor (project-wide telecaller pick,
        // or a manager-owned lead on the false path). Tagging the wrong
        // ownerType would make RLS/queue surfaces treat a manager-owned lead
        // as if a staff member owned it (or vice-versa).
        ownerType: await this.ownerTypeForUserId(client, actor, ownerId),
        teamId,
        organizationId: actor.organizationId,
      },
      select: {
        id: true,
        name: true,
        phone: true,
        phoneE164: true,
        notes: true,
        budget: true,
        state: true,
        source: true,
        ownerId: true,
        teamId: true,
        createdAt: true,
        updatedAt: true,
        owner: { select: { name: true } },
        project: { select: { id: true, slug: true, name: true } },
      },
    });

    const assignmentMetadata =
      resolution === null
        ? { kind: 'forced-override' as const, ownerId }
        : resolution.kind === 'rule'
          ? {
              kind: 'rule' as const,
              ruleId: resolution.ruleId,
              priority: resolution.priority,
            }
          : resolution.kind === 'team-default'
            ? { kind: 'team-default' as const, teamId }
            : resolution.kind === 'manager-owner'
              ? { kind: 'manager-owner' as const, managerId: resolution.userId }
              : resolution.kind === 'auto-assign'
                ? { kind: 'auto-assign' as const, ownerId: resolution.userId }
                : { kind: 'fallback' as const, fallbackUserId: resolution.userId };

    await client.auditLog.create({
      data: {
        userId: actor.sub,
        organizationId: actor.organizationId,
        action: 'lead.assigned',
        entityType: 'Lead',
        entityId: created.id,
        after: {
          name: created.name,
          phone: created.phone,
          source: created.source,
          ownerId: created.ownerId,
          teamId,
          createdBy: actor.sub,
          ...assignmentMetadata,
          // T-TEAM-ROUND-ROBIN: which team the rotation chose and which were
          // skipped (and why). Present only when auto-assign actually ran.
          ...(autoRouting !== null ? { routing: autoRouting } : {}),
          ...(teamPickedByRotation ? { teamPickedByRotation: true } : {}),
        },
        reason: `lead.create by ${actor.email} (${actor.role})`,
      },
    });

    await client.auditLog.create({
      data: {
        userId: actor.sub,
        organizationId: actor.organizationId,
        action: 'lead.create',
        entityType: 'Lead',
        entityId: created.id,
        after: {
          name: created.name,
          phone: created.phone,
          source: created.source,
          ownerId: created.ownerId,
          teamId,
          createdBy: actor.sub,
        },
        reason: `lead.create by ${actor.email} (${actor.role})`,
      },
    });

    await recordLeadActivity(client, actor, {
      leadId: created.id,
      type: 'STATUS_CHANGE',
      body: `Lead created (${created.source}), assigned to ${created.owner?.name ?? 'nobody'}`,
    });

    return {
      id: created.id,
      name: created.name,
      phone: created.phone,
      notes: created.notes,
      budget: created.budget,
      phoneE164: created.phoneE164,
      state: created.state,
      source: created.source,
      ownerId: created.ownerId,
      ownerName: created.owner?.name ?? null,
      teamId,
      project: created.project ?? null,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt.toISOString(),
    };
  }
  /**
   * Async wrapper around the engine. The engine itself is sync, but
   * the target resolver hits the DB, so we walk the rules in priority
   * order and call the async resolver until one returns a valid
   * (assignable) target. The wrapper returns the engine's
   * discriminated ResolverResult so the caller can audit which path
   * matched.
   *
   * This mirrors the engine's evaluation logic exactly - kept here
   * so the engine stays pure (no async deps) and the service owns
   * DB I/O.
   *
   * @param mode  Mirrors the engine's AssignmentMode. This is the CREATE path,
   *              so it passes 'new-lead': a NEW lead is telecaller work (plan
   *              §3) and neither a rule nor the team default may auto-pick a
   *              sales exec here. The only way a NEW lead reaches an exec is an
   *              explicit operator act - an admin/manager `assignedOwnerId`
   *              pick (handled before this call) or a later manual reassign.
   */
  private async resolveOwnerFromEngine(
    rules: readonly ManagerAssignmentRule[],
    team: Team,
    lead: LeadAttributes,
    resolveTarget: (userId: string) => Promise<TargetUser | null>,
    fallbackUserId: string,
    mode: AssignmentMode = 'any',
  ): Promise<ResolverResult> {
    const allowedRole = mode === 'new-lead' ? 'TELECALLER' : null;
    // Sort: priority ASC, then createdAt ASC. The engine does the
    // same sort; we duplicate it here so the resolver walks in the
    // same order the engine would.
    const sorted = [...rules].sort((a, b) => {
      const pa = a.priority ?? 0;
      const pb = b.priority ?? 0;
      if (pa !== pb) return pa - pb;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    // Pass 1: rule chain.
    for (const rule of sorted) {
      if (rule.teamId !== team.id) continue;
      if (!rule.active) continue;
      if (rule.source !== lead.source) continue;
      if (!this.ruleMatchesCriteria(rule, lead)) continue;
      const target = await resolveTarget(rule.targetUserId);
      if (target === null) continue;
      if (!canUserBeAssignedTo(target)) continue;
      // NEW-lead mode: a sales-exec target does not fire - keep walking so a
      // lower-priority telecaller rule can still win, instead of dead-ending.
      if (allowedRole !== null && target.role !== allowedRole) continue;
      return {
        kind: 'rule',
        ruleId: rule.id,
        userId: target.id,
        priority: rule.priority ?? 0,
      };
    }

    // Pass 2: team default.
    const defaultUserId = team.defaultAssigneeId ?? null;
    if (defaultUserId !== null) {
      const target = await resolveTarget(defaultUserId);
      if (
        target !== null &&
        canUserBeAssignedTo(target) &&
        (allowedRole === null || target.role === allowedRole)
      ) {
        return { kind: 'team-default', userId: target.id };
      }
      // Default points at ADMIN/MANAGER, a deleted user, or (new-lead mode) a
      // sales exec - fall through to the actor fallback rather than risk
      // assigning to the wrong role.
    }

    return { kind: 'fallback', userId: fallbackUserId };
  }

  /** Mirror of the engine's criterion-match logic. */
  private ruleMatchesCriteria(rule: ManagerAssignmentRule, lead: LeadAttributes): boolean {
    return (
      this.criterionMatches(rule.projectId, lead.projectId) &&
      this.criterionMatches(rule.phaseId, lead.phaseId) &&
      this.criterionMatches(rule.language, lead.language) &&
      this.criterionMatches(rule.region, lead.region)
    );
  }

  /** Wildcard-or-exact-match: null/undefined/'' on the rule side = match anything. */
  private criterionMatches(
    ruleValue: string | null | undefined,
    leadValue: string | null | undefined,
  ): boolean {
    if (ruleValue === null || ruleValue === undefined || ruleValue === '') {
      return true;
    }
    if (leadValue === null || leadValue === undefined) return false;
    return ruleValue === leadValue;
  }

  /**
   * POST /api/leads/:id/reassign - manual reassign (Plan §18 D2/D3).
   *
   * Reassigns a Lead from its current owner to `targetUserId`,
   * preserving the state machine. Allowed for ADMIN (any team)
   * and MANAGER (same team as the lead only). TELECALLER +
   * SALES_EXEC cannot reassign - they can update their own leads
   * via PATCH but not move them sideways.
   *
   * The target user's role must permit owning the lead at its
   * current state (mirrors the lane rules in the state machine):
   *   - TELECALLER: NEW / CONTACTED / VISIT_REQUESTED /
   *     VISIT_SCHEDULED / RESCHEDULED / NO_SHOW
   *   - SALES_EXEC: VISITED / NEGOTIATION / BOOKING_INITIATED
   *   - MANAGER / ADMIN: any state (including terminal)
   *
   * Implementation per Plan §18 + DESIGN.md §3: everything happens
   * inside one `withRlsContext` transaction so the Lead update, the
   * AuditLog row, and the new ownerType are atomic. The previous
   * co-owner (if any) is NULLed on reassign - co-ownership is a
   * transient state for short handoffs; the new owner takes the
   * lead cleanly.
   *
   * Does NOT fan out reminders or fire SSE events here - those
   * are follow-ups (T-DOC scope, not in this commit). The audit
   * row IS the durable signal a downstream consumer can replay.
   */
  async reassign(actor: JwtPayload, dto: ReassignLeadDto): Promise<LeadRow> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      // 1. Fetch the lead WITH its current owner + team so the
      //    role/team checks don't have to be re-issued in tx.
      const existing = await tx.lead.findUnique({
        where: { id: dto.leadId },
        select: {
          id: true,
          ownerId: true,
          ownerType: true,
          teamId: true,
          state: true,
          coOwnerId: true,
          name: true,
          phone: true,
          notes: true,
          source: true,
          project: { select: { id: true, slug: true, name: true } },
          createdAt: true,
          owner: { select: { name: true } },
        },
      });
      if (existing === null) {
        throw new NotFoundException(`Lead ${dto.leadId} not found`);
      }

      // 2. Actor can reassign this lead at all? Same shape as
      //    assertCanEditLead (TELECALLER/SALES_EXEC cannot move
      //    sideways; MANAGER must lead the lead's team OR own it;
      //    ADMIN/OWNER always).
      if (!(await this.canActOnLead(tx as unknown as PrismaClient, actor, existing))) {
        throw new ForbiddenException('You cannot reassign this lead');
      }

      // 3. Target user exists + is in the right team? ADMIN can
      //    move to any user; MANAGER must match one of their teams.
      //    T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): "the right
      //    team" is resolved via the target's TeamMember rows now
      //    (User.teamId is gone). T-OWNER-TEAM (2026-12-04): the teams the
      //    target LEADS are candidates too - a manager is not a TeamMember of
      //    the team they lead, so membership alone resolved to nothing and the
      //    lead kept the previous team.
      const [target, targetMemberships] = await Promise.all([
        // T-ORG-EXPLICIT: a User has `organizationId`, but `User` has no RLS,
        // so an id-only lookup resolves a user in ANOTHER ORG. Scope it.
        tx.user.findFirst({
          where: { id: dto.targetUserId, organizationId: actor.organizationId },
          select: { id: true, role: true, name: true },
        }),
        tx.teamMember.findMany({
          where: { userId: dto.targetUserId, organizationId: actor.organizationId },
          orderBy: { assignedAt: 'asc' },
          select: { teamId: true },
        }),
      ]);
      if (target === null) {
        throw new NotFoundException(`Target user ${dto.targetUserId} not found`);
      }
      const targetManagedTeamIds =
        target.role === 'MANAGER'
          ? await this.teamAccess.getManagedTeamIds(tx as never, target.id, actor.organizationId)
          : [];
      // A lead owned by a manager MUST sit on a team that manager leads, or
      // their own queue cannot see it. Managed teams therefore outrank plain
      // membership when both exist.
      const targetTeamIds = [...targetManagedTeamIds, ...targetMemberships.map((m) => m.teamId)];
      let targetTeamId: string | null = targetTeamIds[0] ?? null;
      if (actor.role === 'MANAGER') {
        const managedTeamIds = await this.managerTeamIds(tx as unknown as PrismaClient, actor);
        const overlap = targetTeamIds.find((id) => managedTeamIds.includes(id));
        if (overlap === undefined) {
          throw new ForbiddenException(
            'Manager can only reassign to a user in one of their own teams',
          );
        }
        targetTeamId = overlap;
      }

      // 4. Target user's role can own the lead at its current
      //    state? Mirrors the lane rules in the state machine.
      //    OWNER is treated as ADMIN for this check (OWNER doesn't
      //    have a lead lane - it can own anything).
      if (!canRoleOwnState(existing.state, target.role as Role)) {
        throw new BadRequestException(
          `Target user's role ${target.role} cannot own a lead in state ${existing.state}`,
        );
      }

      // 4b. T-TEAM-LEADS-CLOSED (2026-12-04): the target's team must accept
      //     leads. The switch is a property of the TEAM, so it applies however
      //     the reassign was asked for - an admin naming the user, a manager
      //     moving within their own team, anything. Without this a closed team
      //     keeps receiving work through the back door, one lead at a time.
      if (targetTeamId !== null) {
        const targetTeam = await tx.team.findUnique({
          where: { id: targetTeamId },
          select: { name: true, acceptsLeads: true },
        });
        if (targetTeam !== null && targetTeam.acceptsLeads === false) {
          throw new BadRequestException(
            `${targetTeam.name} is switched off for lead assignment - turn it on from Teams first.`,
          );
        }
      }

      // 5. Same-owner reassign is a no-op; return the current row.
      //    We still want the audit row though - the reason is
      //    captured in the body and the operation is logically
      //    a "no-op write" the caller might want to record.
      const newOwnerType = this.ownerTypeForRole(target.role as Role);
      const isNoOp = existing.ownerId === target.id;

      if (isNoOp) {
        return {
          id: existing.id,
          name: existing.name,
          phone: existing.phone,
          notes: existing.notes,
          status: existing.state,
          source: existing.source,
          ownerId: existing.ownerId,
          // Same-owner reassign: the owner hasn't changed, so
          // existing.owner.name is the right value to return.
          ownerName: existing.owner?.name ?? target.name,
          projectId: existing.project?.id ?? null,
          projectName: existing.project?.name ?? null,
          projectSlug: existing.project?.slug ?? null,
          createdAt: existing.createdAt.toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }

      // 6. Update the lead + the audit row, in one transaction.
      //    coOwnerId is carried over untouched, because co-ownership is about
      //    the SEAT, not about who the owner is, and a reassign does not
      //    invalidate a second person's read access. The one case it cannot
      //    carry is a co-owner who is being made the owner: that would put the
      //    same human in both seats, and two things read the column as "another
      //    person" - the visit conductor (a co-owner is who gets asked about
      //    the visit) and the three co-owner RLS arms. So that one clears.
      //    The same-owner branch above returns before reaching this, so a
      //    no-op reassign never writes the column at all.
      //    teamId: Lead.teamId is NOT NULL. If the target user has
      //    a team, the lead follows them (for a MANAGER this is
      //    specifically the OVERLAPPING team resolved above; for
      //    ADMIN/OWNER, the target's first team). If the target has no
      //    team (rare - only OWNER, in current data), the lead
      //    keeps its existing teamId. ADMIN is the only role that
      //    can assign to a team-less user (MANAGER is gated by
      //    the team-mismatch check above).
      const newTeamId = targetTeamId ?? existing.teamId;
      // The only co-owner a reassign clears: the one who just became the owner.
      const clearsCoOwner = existing.coOwnerId === target.id;
      const updated = await tx.lead.update({
        where: { id: existing.id },
        data: {
          ownerId: target.id,
          ownerType: newOwnerType,
          teamId: newTeamId,
          ...(clearsCoOwner ? { coOwnerId: null } : {}),
        },
        select: {
          id: true,
          name: true,
          phone: true,
          notes: true,
          budget: true,
          state: true,
          source: true,
          ownerId: true,
          createdAt: true,
          updatedAt: true,
          project: { select: { id: true, slug: true, name: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          action: 'lead.reassign',
          entityType: 'Lead',
          entityId: updated.id,
          before: {
            ownerId: existing.ownerId,
            ownerType: existing.ownerType,
            teamId: existing.teamId,
            coOwnerId: existing.coOwnerId,
          },
          after: {
            ownerId: updated.ownerId,
            ownerType: newOwnerType,
            teamId: newTeamId,
            coOwnerId: clearsCoOwner ? null : existing.coOwnerId,
          },
          reason: dto.reason,
        },
      });

      await recordLeadActivity(tx, actor, {
        leadId: updated.id,
        type: 'ASSIGNMENT',
        body: withDetail(
          `Reassigned from ${existing.owner?.name ?? 'nobody'} to ${target.name}`,
          dto.reason,
        ),
      });

      // Notify the new owner that the lead was handed to them.
      this.emitBestEffort(target.id, {
        type: 'lead.reassigned',
        title: 'Lead reassigned to you',
        body: `${updated.name} was assigned to you.`,
        leadId: updated.id,
      });
      // The rep who lost it used to learn this from the lead list quietly
      // disappearing. Say it out loud (2026-12-10).
      if (existing.ownerId !== target.id && existing.ownerId !== actor.sub) {
        this.emitBestEffort(existing.ownerId, {
          type: 'lead.reassigned',
          title: 'Lead handed to someone else',
          body: `${updated.name} was reassigned to ${target.name}.`,
          leadId: updated.id,
        });
      }
      void this.announceToSupervisors(
        actor,
        updated.id,
        [target.id, existing.ownerId, clearsCoOwner ? null : existing.coOwnerId],
        {
          type: 'lead.reassigned',
          title: `Lead reassigned: ${updated.name}`,
          body: `${updated.name} moved from ${existing.owner?.name ?? 'nobody'} to ${target.name}.`,
        },
      );

      return {
        id: updated.id,
        name: updated.name,
        phone: updated.phone,
        notes: updated.notes,
        budget: updated.budget,
        status: updated.state,
        source: updated.source,
        ownerId: updated.ownerId,
        ownerName: target.name,
        projectId: updated.project?.id ?? null,
        projectName: updated.project?.name ?? null,
        projectSlug: updated.project?.slug ?? null,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  /**
   * PATCH /api/leads/:id/co-owner - set or clear the lead's co-owner.
   * Mirrors reassign's permission + audit-tx shape.
   *
   *   - MANAGER: same-team co-owner only.
   *   - ADMIN/OWNER: any assignable user (cross-team).
   *   - coOwnerId = null clears the co-owner.
   *   - The co-owner must be an assignable role (TELECALLER/SALES_EXEC/
   *     MANAGER) and cannot be the lead's owner.
   */
  async setCoOwner(actor: JwtPayload, dto: SetLeadCoOwnerDto): Promise<LeadRow> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      // 1. Fetch the lead + current owner/team.
      const existing = await tx.lead.findUnique({
        where: { id: dto.leadId },
        select: {
          id: true,
          ownerId: true,
          ownerType: true,
          teamId: true,
          state: true,
          coOwnerId: true,
          name: true,
          phone: true,
          notes: true,
          source: true,
          project: { select: { id: true, slug: true, name: true } },
          createdAt: true,
          owner: { select: { name: true } },
          coOwner: { select: { name: true } },
        },
      });
      if (existing === null) {
        throw new NotFoundException(`Lead ${dto.leadId} not found`);
      }

      // 2. Actor can set a co-owner on this lead at all? Same predicate as
      //    reassign: the teams they lead OR ownership of the lead.
      if (!(await this.canActOnLead(tx as unknown as PrismaClient, actor, existing))) {
        throw new ForbiddenException('You cannot assign a co-owner to this lead');
      }

      // 3. Resolve + validate the target (or clear).
      let newCoOwnerId: string | null = null;
      let newCoOwnerName: string | null = null;
      if (dto.coOwnerId !== null) {
        // T-ORG-EXPLICIT: scope the co-owner lookup to the actor's org.
        const target = await tx.user.findFirst({
          where: { id: dto.coOwnerId, organizationId: actor.organizationId },
          select: { id: true, role: true, name: true },
        });
        if (target === null) {
          throw new NotFoundException(`Co-owner user ${dto.coOwnerId} not found`);
        }
        // MANAGER may only co-own within one of their own teams. A target who
        // LEADS a team counts as being in it - they are not a TeamMember of
        // their own team (T-OWNER-TEAM).
        if (actor.role === 'MANAGER') {
          const [managedTeamIds, targetTeamIds] = await Promise.all([
            this.managerTeamIds(tx as unknown as PrismaClient, actor),
            this.ownedTeamIds(tx as unknown as PrismaClient, target.id, actor.organizationId),
          ]);
          const hasOverlap = targetTeamIds.some((id) => managedTeamIds.includes(id));
          if (!hasOverlap) {
            throw new ForbiddenException(
              'Manager can only assign a co-owner in one of their own teams',
            );
          }
        }
        // Co-owner must be an assignable role (can work the lead). The
        // owner + manager lane both hold here for co-ownership.
        if (!canUserBeAssignedTo(target) && target.role !== 'MANAGER') {
          throw new BadRequestException(`User's role ${target.role} cannot be a lead co-owner`);
        }
        // Cannot co-own your own lead.
        if (target.id === existing.ownerId) {
          throw new BadRequestException('The lead owner cannot also be the co-owner');
        }
        newCoOwnerId = target.id;
        newCoOwnerName = target.name;
      }

      // 4. Update + audit in one transaction. A no-op (unchanged
      //    co-owner) is still recorded for the audit trail.
      const isNoOp = existing.coOwnerId === newCoOwnerId;

      const updated = await tx.lead.update({
        where: { id: existing.id },
        data: { coOwnerId: newCoOwnerId },
        select: {
          id: true,
          name: true,
          phone: true,
          notes: true,
          budget: true,
          state: true,
          source: true,
          ownerId: true,
          coOwnerId: true,
          createdAt: true,
          updatedAt: true,
          project: { select: { id: true, slug: true, name: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          action: isNoOp ? 'lead.co_owner.noop' : 'lead.co_owner',
          entityType: 'Lead',
          entityId: updated.id,
          before: { coOwnerId: existing.coOwnerId },
          after: { coOwnerId: updated.coOwnerId },
          reason: dto.reason,
        },
      });

      // An unchanged co-owner leaves an audit row but nothing worth showing
      // on the timeline.
      if (!isNoOp) {
        await recordLeadActivity(tx, actor, {
          leadId: updated.id,
          type: 'ASSIGNMENT',
          body: withDetail(
            newCoOwnerName !== null
              ? `Co-owner set: ${newCoOwnerName}`
              : `Co-owner cleared: ${existing.coOwner?.name ?? 'none'}`,
            dto.reason,
          ),
        });
      }

      return {
        id: updated.id,
        name: updated.name,
        phone: updated.phone,
        notes: updated.notes,
        budget: updated.budget,
        status: updated.state,
        source: updated.source,
        ownerId: updated.ownerId,
        ownerName: existing.owner?.name ?? null,
        projectId: updated.project?.id ?? null,
        projectName: updated.project?.name ?? null,
        projectSlug: updated.project?.slug ?? null,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  /**
   * PATCH /api/leads/:id - mutable fields only. State transitions go
   * through the dedicated transition endpoint so the state-machine guard
   * always runs.
   */
  async update(actor: JwtPayload, leadId: string, dto: UpdateLeadDto): Promise<LeadRow> {
    // T-LEAD-AUDIENCE (2026-12-10): the write and the announcement are split so
    // the notification fires AFTER the transaction commits. A bell row for an
    // edit that rolled back is a worse lie than a missing one.
    const result = await withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const existing = await tx.lead.findUnique({
        where: { id: leadId },
        select: {
          id: true,
          ownerId: true,
          coOwnerId: true,
          teamId: true,
          name: true,
          email: true,
          phone: true,
          notes: true,
          budget: true,
          noteColor: true,
          state: true,
          source: true,
          updatedAt: true,
          owner: { select: { name: true } },
          project: { select: { id: true, slug: true, name: true } },
        },
      });
      if (!existing) {
        throw new NotFoundException(`Lead ${leadId} not found`);
      }

      // Role lane: staff can only edit their own leads (or ones they
      // co-own); manager can edit any lead in a team they lead; admin/owner
      // can edit any.
      await this.assertCanEditLead(
        tx as unknown as PrismaClient,
        actor,
        existing.ownerId,
        existing.coOwnerId,
        existing.teamId,
      );

      // A phone edit must not steal another lead's number. The unique index
      // on (organizationId, phoneE164) is the backstop and a lost race still
      // answers 409 through the global filter, but the pre-check is what names
      // the number instead of saying "a record with these values exists".
      if (dto.phone !== undefined) {
        const nextPhone = leadPhoneColumns(toPhoneInput(dto.phone, dto.phoneCountry));
        const clash = await tx.lead.findFirst({
          where: {
            organizationId: actor.organizationId,
            projectId: existing.project.id,
            id: { not: leadId },
            OR: [{ phoneE164: nextPhone.phoneE164 }, { phone: nextPhone.phone }],
          },
          select: { id: true },
        });
        if (clash !== null) {
          throw new BadRequestException(
            `Lead with phone ${dto.phone} already exists in this organization`,
          );
        }
      }

      const updated = await tx.lead.update({
        where: { id: leadId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.email !== undefined
            ? { email: dto.email && dto.email.trim().length > 0 ? dto.email : null }
            : {}),
          ...(dto.phone !== undefined
            ? leadPhoneColumns(toPhoneInput(dto.phone, dto.phoneCountry))
            : {}),
          // T-NOTES (2026-11-27): `null` clears the note deliberately (the
          // operator emptied the box); `undefined` leaves it alone. That is
          // the same convention email uses one line up.
          ...(dto.notes !== undefined
            ? { notes: dto.notes && dto.notes.trim().length > 0 ? dto.notes : null }
            : {}),
          // T-LEAD-BUDGET (2026-11-27): same convention - `null` clears a band
          // that turned out to be wrong, `undefined` leaves it.
          ...(dto.budget !== undefined ? { budget: dto.budget } : {}),
          // T-LEAD-NOTE-COLOR (2026-12-10): a colour button sends only this
          // field, and the edit dialog never sends it - `undefined` leaves the
          // flag alone, so saving text does not wipe it.
          ...(dto.noteColor !== undefined ? { noteColor: dto.noteColor } : {}),
        },
        select: {
          id: true,
          name: true,
          phone: true,
          notes: true,
          budget: true,
          noteColor: true,
          state: true,
          source: true,
          ownerId: true,
          createdAt: true,
          updatedAt: true,
          owner: { select: { name: true } },
          project: { select: { id: true, slug: true, name: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          action: 'lead.update',
          entityType: 'Lead',
          entityId: updated.id,
          before: {
            name: existing.name,
            email: existing.email,
            phone: existing.phone,
            notes: existing.notes,
            budget: existing.budget,
            noteColor: existing.noteColor,
          },
          after: {
            name: updated.name,
            email: dto.email,
            phone: updated.phone,
            // The note is the only field here that staff write in free text,
            // so the audit row keeps both sides of it (T-NOTES).
            notes: updated.notes,
            budget: updated.budget,
            noteColor: updated.noteColor,
          },
          reason: `lead.update by ${actor.email} (${actor.role})`,
        },
      });

      // What actually moved, in the operator's words. The diff is computed from
      // the row we read and the row we wrote, so a save with no changes sends
      // nothing and a colour tap reports one field, not six.
      const changed: string[] = [];
      if (existing.name !== updated.name) changed.push('name');
      if (dto.email !== undefined && existing.email !== dto.email) changed.push('email');
      if (existing.phone !== updated.phone) changed.push('phone');
      if (existing.notes !== updated.notes) changed.push('notes');
      if (existing.budget !== updated.budget) changed.push('budget');
      if (existing.noteColor !== updated.noteColor) changed.push('note colour');

      return {
        row: {
          id: updated.id,
          name: updated.name,
          phone: updated.phone,
          notes: updated.notes,
          budget: updated.budget,
          noteColor: updated.noteColor,
          status: updated.state,
          source: updated.source,
          ownerId: updated.ownerId,
          ownerName: updated.owner?.name ?? null,
          projectId: updated.project?.id ?? null,
          projectName: updated.project?.name ?? null,
          projectSlug: updated.project?.slug ?? null,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        },
        audience: {
          id: updated.id,
          name: updated.name,
          ownerId: updated.ownerId,
          coOwnerId: existing.coOwnerId,
        },
        changed,
      };
    });

    if (result.changed.length > 0) {
      await this.announceLeadEdit(actor, result.audience, result.changed);
    }
    return result.row;
  }

  /**
   * Tell the people around a lead that somebody edited it (2026-12-10).
   *
   * The holders (owner, co-owner) get the change in the second person, because
   * they are being told about their own lead. A manager gets it in the third,
   * because they are watching somebody else's work - which is the exact
   * behaviour the owner asked for: "manager should monitor everything their
   * telecaller/sales_exec does".
   */
  private async announceLeadEdit(
    actor: JwtPayload,
    lead: { id: string; name: string; ownerId: string; coOwnerId: string | null },
    changed: readonly string[],
  ): Promise<void> {
    if (this.notifications === undefined) return;
    const what = changed.join(', ');
    const holders = new Set<string>([lead.ownerId, lead.coOwnerId ?? '']);
    holders.delete(actor.sub);

    // leadAudience never throws (it answers [] instead), so the holders keep
    // their notice even when the audience cannot be resolved.
    const audience = await this.leadAudience(actor, lead.id);

    for (const recipient of audience) {
      // Holders get their own wording below, and the actor never gets told about
      // their own click - both would be a second bell row for one action.
      if (holders.has(recipient) || recipient === actor.sub) continue;
      await this.emitNow(recipient, {
        type: 'lead.updated',
        title: `Lead updated: ${lead.name}`,
        body: `${actor.email} changed ${what}.`,
        leadId: lead.id,
      });
    }
    for (const holder of holders) {
      await this.emitNow(holder, {
        type: 'lead.updated',
        title: 'Your lead was updated',
        body: `${lead.name}: ${actor.email} changed ${what}.`,
        leadId: lead.id,
      });
    }
  }

  /**
   * POST /api/leads/:id/transition - drive the state machine.
   * Re-reads the lead inside the RLS transaction so the state-machine
   * guard sees the ACTUAL current state, not the client's stale view.
   */
  async transition(actor: JwtPayload, dto: LeadStateTransitionDto): Promise<LeadRow> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) =>
      this.applyTransition(actor, dto, tx as unknown as PrismaClient, 'auto'),
    );
  }

  /**
   * The same transition, run inside a CALLER'S existing transaction.
   *
   * WHY THIS EXISTS (2026-09-30 - a 30s `Transaction API error: query cannot be
   * executed on expired transaction` on POST /api/visits). `transition()` opens
   * its own `withRlsContext` transaction on a SEPARATE pooled connection. Calling
   * it while the caller is already inside a transaction therefore puts two
   * connections on the same row: the outer one holds the lead lock, the nested
   * one waits for it, and the outer one is awaiting the nested one. That is a
   * self-deadlock, and it resolves as a 30s timeout, not a lock error (the outer
   * transaction is the one that expires, so the failure surfaces at whatever
   * statement the outer transaction runs NEXT - which is why the reported
   * stack pointed at an unrelated `tx.auditLog.create`).
   *
   * It only bit when the outer transaction had actually written the Lead row -
   * i.e. a SALES_EXEC scheduling a visit on a lead they did not own, where
   * `grantExecLeadVisibility` updates `coOwnerId` first. `findUnique` alone takes
   * no row lock in READ COMMITTED, so the same call usually succeeded, which is
   * what made this look like an intermittent hang.
   *
   * Passing the caller's client keeps everything on ONE connection: the nested
   * writes see the outer transaction's uncommitted state, no second connection is
   * checked out, and the visit + lead transition + audits commit atomically.
   *
   * Mirrors `createInTransaction` - the same pattern, for the same reason.
   */
  async transitionInTransaction(
    actor: JwtPayload,
    dto: LeadStateTransitionDto,
    clientOverride: PrismaClient,
    // 'skip' lets the caller (visits) write its own richer timeline row instead
    // of the automatic STATUS_CHANGE one, so one action leaves ONE row.
    activity: 'auto' | 'skip' = 'auto',
  ): Promise<LeadRow> {
    return this.applyTransition(actor, dto, clientOverride, activity);
  }

  /**
   * Internal helper. Pure async - does NOT open a transaction, so the caller must
   * already have the RLS context set up (either the public `transition()` wrapper,
   * or a parent `withRlsContext` via `transitionInTransaction`). Mirrors
   * `_createWithClient`.
   */
  private async applyTransition(
    actor: JwtPayload,
    dto: LeadStateTransitionDto,
    client: PrismaClient,
    activity: 'auto' | 'skip',
  ): Promise<LeadRow> {
    // All statements below run through this client. Naming it `tx` keeps the body
    // identical to when it lived inside the withRlsContext callback.
    const tx = client;
    const existing = await tx.lead.findUnique({
      where: { id: dto.leadId },
      select: {
        id: true,
        ownerId: true,
        // T-LEAD-AUDIENCE (2026-12-10): the co-owner is a recipient of the
        // status-change notice, so the transition needs the id in hand.
        coOwnerId: true,
        teamId: true,
        state: true,
        name: true,
        phone: true,
        notes: true,
        source: true,
        project: { select: { id: true, slug: true, name: true } },
        createdAt: true,
        updatedAt: true,
        owner: { select: { name: true } },
      },
    });
    if (!existing) {
      throw new NotFoundException(`Lead ${dto.leadId} not found`);
    }

    const verdict = canTransition({
      from: existing.state,
      to: dto.toState,
      role: actor.role as Role,
    });
    if (!verdict.ok) {
      if (verdict.code === 'INVALID_TRANSITION') {
        throw new BadRequestException(
          `Cannot transition lead from ${verdict.from} to ${verdict.to} (no such edge in the state machine)`,
        );
      }
      throw new ForbiddenException(
        `Role ${verdict.role} cannot transition lead from ${verdict.from} to ${verdict.to}`,
      );
    }

    // Backing out of BOOKING_INITIATED while a token is held would leave the
    // lead saying "Negotiation" over a live TOKEN booking (lead-state-sync only
    // re-derives on booking changes). Refuse, and say how to fix it.
    if (existing.state === 'BOOKING_INITIATED' && dto.toState === 'NEGOTIATION') {
      const activeToken = await tx.booking.count({
        where: { leadId: existing.id, status: 'TOKEN' },
      });
      if (activeToken > 0) {
        throw new ConflictException(
          'Cannot move back to Negotiation while a token booking is active. Cancel or reject the booking first.',
        );
      }
    }

    // Reopening a WON lead over an APPROVED booking would leave the lead open
    // while its unit stays booked. The booking must be cancelled first.
    if (existing.state === 'WON' && dto.toState !== 'WON') {
      const approved = await tx.booking.count({
        where: { leadId: existing.id, status: 'APPROVED' },
      });
      if (approved > 0) {
        throw new ConflictException(
          'Cannot reopen a won lead while an approved booking exists. Cancel the booking first.',
        );
      }
    }

    // No-op transition: still record an audit row? No - same-state
    // is genuinely a no-op; skip the write entirely.
    if (verdict.reason === 'SAME_STATE') {
      return {
        id: existing.id,
        name: existing.name,
        phone: existing.phone,
        notes: existing.notes,
        status: existing.state,
        source: existing.source,
        ownerId: existing.ownerId,
        ownerName: existing.owner?.name ?? null,
        projectId: existing.project?.id ?? null,
        projectName: existing.project?.name ?? null,
        projectSlug: existing.project?.slug ?? null,
        createdAt: existing.createdAt.toISOString(),
        updatedAt: existing.updatedAt.toISOString(),
      };
    }

    // CALL-BACK APPOINTMENT (owner, 2026-12-18): "for call back status, user should
    // enter the date of the follow up". The date is the whole content of that state -
    // a Call back with no time is a lead that never resurfaces on the dashboard - so
    // it is required there and refused everywhere else. Refusing it elsewhere matters
    // just as much: a stale `followUpAt` left on a CONTACTED lead would keep it in the
    // follow-up lists for ever.
    if (dto.toState === 'CALL_BACK' && dto.followUpAt === undefined) {
      throw new BadRequestException(
        'A call-back needs the date and time the customer asked for (followUpAt)',
      );
    }
    if (dto.toState !== 'CALL_BACK' && dto.followUpAt !== undefined) {
      throw new BadRequestException('followUpAt is only accepted when moving a lead to Call back');
    }

    const updated = await tx.lead.update({
      where: { id: existing.id },
      data: {
        state: dto.toState,
        // Set on Call back, cleared on the way out. One field, one writer, so the
        // dashboard's follow-up counts can never list a lead that was already called
        // back or that moved on.
        followUpAt: dto.toState === 'CALL_BACK' ? new Date(dto.followUpAt as string) : null,
        // A NEW appointment gets a NEW reminder (2026-12-18). The stamp the reminder
        // cron claims has to be cleared here, in the same write that moves the date:
        // otherwise a customer who postpones from today to tomorrow is silently never
        // reminded again, because the cron's `followUpNotifiedAt IS NULL` scan skips
        // the row for ever. Cleared on every transition, not only on Call back, so
        // leaving and re-entering the state also re-arms it.
        followUpNotifiedAt: null,
      },
      select: {
        id: true,
        name: true,
        phone: true,
        notes: true,
        budget: true,
        state: true,
        source: true,
        ownerId: true,
        followUpAt: true,
        createdAt: true,
        updatedAt: true,
        owner: { select: { name: true } },
        project: { select: { id: true, slug: true, name: true } },
      },
    });

    await tx.auditLog.create({
      data: {
        userId: actor.sub,
        organizationId: actor.organizationId,
        action: 'lead.transition',
        entityType: 'Lead',
        entityId: updated.id,
        before: { state: existing.state },
        after: {
          state: updated.state,
          ...(updated.followUpAt === null ? {} : { followUpAt: updated.followUpAt.toISOString() }),
        },
        reason: dto.reason ?? `state change by ${actor.email} (${actor.role})`,
      },
    });

    if (activity === 'auto') {
      await recordLeadActivity(tx, actor, {
        leadId: updated.id,
        type: 'STATUS_CHANGE',
        body: withDetail(
          `${leadStateLabel(existing.state)} -> ${leadStateLabel(updated.state)}`,
          dto.reason,
          dto.notes,
        ),
      });
    }

    // T-VISIT-LEAD-SYNC (2026-10-09): keep the lead's open visits in step with
    // its new state (visited/advanced -> completed, dead/backed-out -> cancelled,
    // rescheduled/no-show mirrored). Same transaction as the state write, so the
    // two cannot come apart. The rule is `visitFateForLeadState` in
    // @shadhil/api-types; this REPLACES the old dead-lead-only close, which let a
    // lead walk to WON while its visit stayed SCHEDULED in "Today's visits".
    if (existing.state !== updated.state) {
      await syncVisitsToLeadState(tx as unknown as PrismaClient, actor, updated.id, updated.state);
    }

    // Notify the people around the lead that its state changed (e.g. a visit was
    // booked, a deal moved to negotiation).
    //
    // 2026-12-10: this used to notify the owner only, and only when the actor
    // was somebody else - so a telecaller moving their OWN lead told nobody,
    // which is the one case a manager most wants to see. Now the holders
    // (owner and co-owner) are told unless they made the change, and the
    // managers are told regardless, because watching their team is their job.
    const movedTo = leadStateLabel(updated.state);
    if (existing.ownerId !== actor.sub) {
      this.emitBestEffort(existing.ownerId, {
        type: 'lead.transition',
        title: 'Lead status changed',
        body: `${updated.name} moved to ${movedTo}.`,
        leadId: updated.id,
      });
    }
    if (existing.coOwnerId !== null && existing.coOwnerId !== actor.sub) {
      this.emitBestEffort(existing.coOwnerId, {
        type: 'lead.transition',
        title: 'Lead status changed',
        body: `${updated.name} moved to ${movedTo}.`,
        leadId: updated.id,
      });
    }
    void this.announceToSupervisors(actor, updated.id, [existing.ownerId, existing.coOwnerId], {
      type: 'lead.transition',
      title: `Lead moved: ${updated.name}`,
      body: `${updated.name} moved to ${movedTo}.`,
    });

    return {
      id: updated.id,
      name: updated.name,
      phone: updated.phone,
      notes: updated.notes,
      budget: updated.budget,
      status: updated.state,
      source: updated.source,
      ownerId: updated.ownerId,
      ownerName: updated.owner?.name ?? null,
      followUpAt: updated.followUpAt === null ? null : updated.followUpAt.toISOString(),
      projectId: updated.project?.id ?? null,
      projectName: updated.project?.name ?? null,
      projectSlug: updated.project?.slug ?? null,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // Delete (autoplan 2026-09-07, D13/D14/D17/D19)
  // -------------------------------------------------------------------------

  /**
   * DELETE /api/leads/:id - hard delete, OWNER/ADMIN only (D14: mirrors the
   * `lead_delete_admin` RLS policy exactly; withRlsContext maps OWNER →
   * ADMIN at the Postgres layer, so both roles pass).
   *
   * Guard semantics (D13/D17):
   *   - WON leads and leads with ANY booking are unrecoverable history:
   *     revenue records (Booking cascades on Lead delete - schema.prisma)
   *     and the customer's chat/visit trail must not vanish. 409 with
   *     what/why/fix copy.
   *   - The guard lives in the deleteMany `where` clause, NOT a
   *     select-then-delete: check-then-act has a TOCTOU window (a
   *     transition or booking create between check and delete would
   *     sail through). One atomic statement; 0 rows deleted means
   *     classify by re-reading INSIDE the same tx.
   *
   * Audit (A2/G-1): the before-snapshot is the ONLY trace of the lead
   * after this runs (AuditLog has no lead FK, so it survives the
   * cascade) - snapshot the full row. Same tx: null any
   * WhatsappUnknownContact.convertedToLeadId pointing here (bare unique
   * string, no FK - cascade never touches it, D19).
   */
  /**
   * Delete several leads in one action (POST /leads/bulk-delete).
   *
   * A LOOP OVER `delete`, deliberately: that method owns the guard (WON, any
   * booking), the audit before-snapshot and the RLS transaction, and duplicating
   * those rules here is how they drift. The cost is one transaction per lead,
   * which is fine for a cleanup of at most a hundred.
   *
   * A refusal is a RESULT, not an error: the caller gets back what was deleted
   * and what stayed, with the reason the operator can act on. Only an
   * unexpected failure (permissions, deadlock) escapes.
   */
  async deleteMany(actor: JwtPayload, leadIds: string[]): Promise<BulkDeleteLeadsResult> {
    if (actor.role !== 'ADMIN' && actor.role !== 'OWNER') {
      throw new ForbiddenException('Only admins and managers (owner/admin) can delete leads');
    }
    const deleted: string[] = [];
    const refused: Array<{ id: string; reason: string }> = [];
    for (const id of Array.from(new Set(leadIds))) {
      try {
        await this.delete(actor, id);
        deleted.push(id);
      } catch (error) {
        if (error instanceof ConflictException || error instanceof NotFoundException) {
          refused.push({ id, reason: error.message });
          continue;
        }
        throw error;
      }
    }
    return { deleted, refused };
  }

  async delete(actor: JwtPayload, leadId: string): Promise<{ id: string }> {
    if (actor.role !== 'ADMIN' && actor.role !== 'OWNER') {
      throw new ForbiddenException('Only admins and managers (owner/admin) can delete leads');
    }

    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      // Full row first: it becomes the audit before-snapshot AND the
      // 0-rows classifier (was it ever there? was it blocked?). The bookings
      // come along because they cascade: for a lead whose only bookings are
      // CANCELLED/REJECTED this snapshot is the last record of them.
      const existing = await tx.lead.findUnique({
        where: { id: leadId },
        select: {
          id: true,
          name: true,
          phone: true,
          notes: true,
          phoneE164: true,
          email: true,
          source: true,
          state: true,
          ownerId: true,
          ownerType: true,
          coOwnerId: true,
          teamId: true,
          projectId: true,
          createdAt: true,
          updatedAt: true,
          bookings: {
            select: {
              id: true,
              unitId: true,
              userId: true,
              status: true,
              amount: true,
              listAmount: true,
              negotiatedRate: true,
              negotiatedAmount: true,
              tokenAmount: true,
              approvedById: true,
              notes: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      if (existing === null) {
        throw new NotFoundException(`Lead ${leadId} not found`);
      }

      // Atomic guarded delete: only removes the row when it is safe to remove
      // (not WON, no LIVE booking). RLS additionally scopes this to rows the
      // admin can see.
      //
      // CANCELLED and REJECTED bookings do NOT block. Cancelling a booking
      // releases the unit but leaves the row behind, so treating every booking
      // as history made "cancel the booking, then delete" impossible: the
      // operator cancelled, closed the lead as LOST, and the row still refused
      // to go (reported from production 2026-12-01). A dead booking is not
      // revenue; the audit snapshot below keeps it.
      const deleted = await tx.lead.deleteMany({
        where: {
          id: leadId,
          state: { not: 'WON' },
          bookings: { none: { status: { in: ['HOLD', 'TOKEN', 'APPROVED'] } } },
        },
      });

      if (deleted.count === 0) {
        // The row existed when we read it but the guard refused it -
        // name the blocker for the operator (re-read is same-tx, so
        // the state we report is the state the delete saw).
        const blocker = await tx.lead.findUnique({
          where: { id: leadId },
          select: { state: true, bookings: { select: { id: true, status: true } } },
        });
        if (blocker === null) {
          // Vanished between our read and the delete: a concurrent
          // admin won the race. Typed 404 (not P2025-as-500).
          throw new NotFoundException(`Lead ${leadId} not found`);
        }
        if (blocker.state === 'WON') {
          throw new ConflictException(
            'This lead is WON - it cannot be deleted. Close it as LOST instead if the deal fell through.',
          );
        }
        const live = blocker.bookings.filter(
          (b) => b.status === 'HOLD' || b.status === 'TOKEN' || b.status === 'APPROVED',
        );
        const liveLabels = live.map((b) => liveBookingStatusLabel(b.status)).join(', ');
        const subject = live.length === 1 ? 'an active booking' : `${live.length} active bookings`;
        throw new ConflictException(
          `This lead has ${subject} (${liveLabels}). Cancel or reject the booking first, then delete the lead - cancelled and rejected bookings never block deletion.`,
        );
      }

      // D19: WhatsappUnknownContact.convertedToLeadId is a bare unique
      // string (no FK) - the cascade never nulls it. Same tx keeps the
      // convert-flow accounting consistent with the delete.
      await tx.whatsappUnknownContact.updateMany({
        where: { convertedToLeadId: leadId },
        data: { convertedToLeadId: null },
      });

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          action: 'lead.delete',
          entityType: 'Lead',
          entityId: leadId,
          // The lead row is GONE after this tx - this JSON snapshot is
          // the only remaining record of what was deleted. Decimal columns
          // are stringified because AuditLog.before is a Json column.
          before: {
            ...existing,
            bookings: existing.bookings.map((b) => ({
              ...b,
              amount: b.amount.toString(),
              listAmount: b.listAmount.toString(),
              negotiatedRate: b.negotiatedRate?.toString() ?? null,
              negotiatedAmount: b.negotiatedAmount?.toString() ?? null,
              tokenAmount: b.tokenAmount?.toString() ?? null,
            })),
          },
          reason: `lead.delete by ${actor.email} (${actor.role})`,
        },
      });

      return { id: leadId };
    });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Removed in T-ARM: the role-based stub (ownerId = actor.sub for
   * all roles) is replaced by the ManagerAssignmentRule engine.
   * The engine lives in manager-assignment.engine.ts; the async
   * wrapper in create() above calls it via resolveOwnerFromEngine.
   */

  private ownerTypeForRole(role: Role): 'TELECALLER' | 'SALES_EXEC' | 'MANAGER' | 'ADMIN' {
    if (role === 'TELECALLER' || role === 'SALES_EXEC' || role === 'MANAGER' || role === 'ADMIN') {
      return role;
    }
    // OWNER creating a lead (rare, only for bootstrapping) - tag as
    // ADMIN so the lead appears in admin queries.
    return 'ADMIN';
  }

  /**
   * T-AUTOASSIGN (2026-09-17): the auto-assign path's ownerType must reflect
   * the resolved OWNER's role, not the creator's. Looks up the user's role by
   * id (org-scoped, mirroring resolveTarget's T-ORG-EXPLICIT guard) and maps
   * it through ownerTypeForRole. Returns 'ADMIN' if the user can't be found
   * or resolves to OWNER (fallback keeps the row valid - the owner write was
   * already scoped by RLS).
   */
  private async ownerTypeForUserId(
    client: PrismaClient,
    actor: JwtPayload,
    userId: string,
  ): Promise<'TELECALLER' | 'SALES_EXEC' | 'MANAGER' | 'ADMIN'> {
    const u = await client.user.findFirst({
      where: { id: userId, organizationId: actor.organizationId },
      select: { role: true },
    });
    return this.ownerTypeForRole(u?.role as Role);
  }

  /**
   * T-AUTOASSIGN (2026-09-17) + T-TEAM-ROUND-ROBIN (2026-10-08): decide who owns
   * a NEW lead based on the creating team's `autoAssignLeads` flag.
   *
   *   autoAssignLeads = false (team has a manager)
   *     The lead is owned by the creating team's manager (pending; the manager
   *     reassigns to a telecaller later). ownerType = MANAGER.
   *
   *   autoAssignLeads = true
   *     Strict ROUND-ROBIN between the teams linked to the lead's project
   *     (ProjectTeam), one lead per team in turn, regardless of headcount or
   *     load. The team routed to longest ago goes next (`lastAssignedAt`, null
   *     first). For the team whose turn it is:
   *       - ON team  -> its least-loaded TELECALLER (openLeads / weight, honoring
   *                     maxOpenLeads). TELECALLERS ONLY: a NEW lead is telecaller
   *                     work (plan §3), never a sales exec.
   *       - OFF team -> its MANAGER directly, as a pending handoff.
   *     A team with NO telecallers is skipped - its manager never receives a
   *     lead just because the team is empty. An ON team whose telecallers are
   *     all at their ceiling, and an OFF team with no manager, are skipped too.
   *     When no team can take the lead it goes to the CREATING team's manager
   *     (last resort); only a managerless creating team falls to the rule chain.
   *
   * The whole pick runs under a per-project advisory lock so two concurrent
   * creates cannot read the same cursor / load and choose the same team. The
   * cursor advances in the SAME transaction as the lead insert, so a failed
   * create (duplicate phone, bad project) rolls the rotation back with it.
   *
   * Every outcome carries `routing` (chosen team, skipped teams + reasons) for
   * the audit log - skipped teams are never silent.
   *
   * Returns `fallback-to-engine` only when neither path can resolve; the caller
   * then runs the existing rule chain.
   */
  private async resolveAutoAssign(
    client: PrismaClient,
    actor: JwtPayload,
    teamRow: {
      id: string;
      managerId: string | null;
      autoAssignLeads: boolean;
      defaultAssigneeId: string | null;
    },
    dto: CreateLeadDto,
  ): Promise<AutoAssignOutcome> {
    const skipped: AutoAssignRouting['skipped'] = [];

    // Manager-owned pending handoff of the CREATING team. A managerless team has
    // nobody to hand off to, so the caller falls back to the rule chain (with
    // `routing` still recorded so the fall-through is auditable).
    //
    // The manager must actually hold the MANAGER role. `Team.managerId` is a bare
    // FK, so seed/demo data (or a role changed after assignment) can leave an
    // OWNER/ADMIN there - and a lead handed to them would show up under the
    // owner instead of a manager. Such a team is treated as managerless and the
    // skip is audited (the setter, assertManagerAssignable, rejects it going forward).
    const creatingManagerOk = await this.isActiveManager(
      client,
      actor.organizationId,
      teamRow.managerId,
    );
    if (teamRow.managerId !== null && !creatingManagerOk) {
      skipped.push({ teamId: teamRow.id, reason: 'invalid-manager' });
    }
    const creatingTeamManager = (branch: AutoAssignRouting['branch']): AutoAssignOutcome => {
      const routing: AutoAssignRouting = {
        branch,
        chosenTeamId: creatingManagerOk ? teamRow.id : null,
        previousLastAssignedAt: null,
        skipped,
      };
      if (teamRow.managerId === null || !creatingManagerOk) {
        return { kind: 'fallback-to-engine', routing };
      }
      return {
        kind: 'manager',
        userId: teamRow.managerId,
        resolution: { kind: 'manager-owner', userId: teamRow.managerId },
        ownerType: 'MANAGER',
        routing,
      };
    };

    // The false path uses `!== true` (not `=== false`) so an undefined/missing
    // flag (pre-migration rows, test mocks) keeps the legacy false-default.
    if (teamRow.autoAssignLeads !== true) {
      return creatingTeamManager('creating-team-off');
    }

    // Serialize routing per project. Held until the surrounding transaction
    // commits/rolls back, so the cursor and load reads below cannot go stale.
    await client.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${dto.projectId}))`);

    const projectTeams = await client.projectTeam.findMany({
      where: { projectId: dto.projectId, organizationId: actor.organizationId },
      select: {
        teamId: true,
        lastAssignedAt: true,
        team: { select: { autoAssignLeads: true, managerId: true, acceptsLeads: true } },
      },
    });
    if (projectTeams.length === 0) return creatingTeamManager('creating-team-fallback');

    const validManagerIds = await this.activeManagerIds(
      client,
      actor.organizationId,
      projectTeams.map((t) => t.team.managerId),
    );

    // T-TEAM-LEADS-CLOSED (2026-12-04): members of a switched-off team are not
    // candidates. Filtering at the pool, not at the pick, keeps the engine pure
    // and means the "nobody eligible" branch below still fires correctly - so a
    // project whose only open team is closed falls back to the creating team's
    // manager instead of quietly feeding the closed team's telecallers.
    const members = await client.teamMember.findMany({
      where: {
        teamId: {
          in: projectTeams.filter((t) => t.team.acceptsLeads !== false).map((t) => t.teamId),
        },
        organizationId: actor.organizationId,
        team: { acceptsLeads: true },
      },
      select: { userId: true, teamId: true, weight: true, maxOpenLeads: true },
    });

    // TELECALLERs ONLY. Sales execs are deliberately NOT candidates: a NEW lead
    // is telecaller work (plan §3), and pooling both roles let an idle exec's
    // 0.0 score beat every working telecaller. Sending a NEW lead to a sales
    // exec stays possible, but only through an explicit operator decision
    // (a ManagerAssignmentRule target, the team's defaultAssigneeId, or an
    // admin/manager `assignedOwnerId` pick) - never this automatic path.
    const memberUsers = await client.user.findMany({
      where: {
        id: { in: [...new Set(members.map((m) => m.userId))] },
        organizationId: actor.organizationId,
        role: 'TELECALLER',
        // T-DELETE-FREES-SEAT (2026-12-04): a soft-deleted account is not a
        // candidate. Deleting a user now removes their TeamMember rows, but a
        // row written before that change would still name somebody who cannot
        // sign in - and the engine would keep handing them first-touch leads.
        deletedAt: null,
      },
      select: { id: true },
    });
    const telecallerIds = new Set(memberUsers.map((u) => u.id));
    const telecallerMembers = members.filter((m) => telecallerIds.has(m.userId));

    // T-WORKLOAD (2026-12-10, owner): capacity is the leads this person still
    // owes the next action, not "everything not yet closed". A telecaller keeps
    // negotiating after the visit, so VISITED and NEGOTIATION count; the booking
    // is written by a manager/exec/owner, so BOOKING_INITIATED does not.
    //
    // Project-scoped for the same reason: a busy telecaller in one project must
    // not be skipped in another. The old query had no project filter at all.
    const openCounts = await client.lead.groupBy({
      by: ['ownerId'],
      where: {
        ownerId: { in: [...telecallerIds] },
        projectId: dto.projectId,
        state: { in: [...TELECALLER_WORKLOAD_STATES] },
      },
      _count: { _all: true },
    });
    const openByOwner = new Map(openCounts.map((g) => [g.ownerId, g._count._all]));

    // T-POOL-EQUAL (2026-12-10, owner): "leads needs to spread across all team
    // telecaller equally when auto-assign is on".
    //
    // The team turn is gone from the pick. Before this, teams took one lead each
    // in strict rotation regardless of headcount, so a team of one took half of
    // everything while a team of five shared the other half. Now every telecaller
    // on every auto-assign team competes in ONE pool on the same score
    // (openLeads / weight), which makes an equal share per PERSON when the
    // weights are equal, a weight-proportional share when they are not, and
    // still respects each member's maxOpenLeads ceiling as a hard gate.
    //
    // A team that has leads switched off contributes nobody: `poolTeams` is
    // filtered to acceptsLeads teams, and `members` was already restricted to
    // them. A person on two auto-assign teams is pooled once (see
    // poolAcrossTeams), with the highest weight and the strictest cap.
    const poolTeams = projectTeams.filter(
      (pt) => pt.team.autoAssignLeads === true && pt.team.acceptsLeads !== false,
    );
    const poolTeamIds = new Set(poolTeams.map((pt) => pt.teamId));
    const poolMembers = telecallerMembers.filter((m) => poolTeamIds.has(m.teamId));

    // T-PERSON-CURSOR (2026-12-10): who waited longest? Derived, not stored -
    // MAX(Lead.createdAt) per owner in this project. A column would be one more
    // thing to keep in sync on every assignment, reassignment and import; the
    // lead rows are already the truth, and `@@index([ownerId])` makes this cheap.
    const poolUserIds = poolMembers.map((m) => m.userId);
    const [lastAssignedRows, receivedRows] =
      poolUserIds.length === 0
        ? [[], []]
        : await Promise.all([
            // The cursor: last lead this person received here, ever.
            client.lead.groupBy({
              by: ['ownerId'],
              where: { projectId: dto.projectId, ownerId: { in: poolUserIds } },
              _max: { createdAt: true },
            }),
            // The share they are owed: leads received inside the fairness window.
            // Windowed so a lifetime total cannot lock someone out; see
            // FAIRNESS_WINDOW_DAYS in the engine.
            client.lead.groupBy({
              by: ['ownerId'],
              where: {
                projectId: dto.projectId,
                ownerId: { in: poolUserIds },
                createdAt: { gte: new Date(Date.now() - FAIRNESS_WINDOW_DAYS * 86_400_000) },
              },
              _count: { _all: true },
            }),
          ]);
    const lastAssignedByUser = new Map<string, number | null>(
      lastAssignedRows.map((row) => {
        const last = row._max?.createdAt ?? null;
        return [row.ownerId, last === null ? null : last.getTime()];
      }),
    );
    const receivedByUser = new Map<string, number>(
      receivedRows.map((row) => [row.ownerId, row._count?._all ?? 0]),
    );

    const pooled = poolAcrossTeams(poolMembers, openByOwner, lastAssignedByUser, receivedByUser);
    const poolPick = pickAutoAssignCandidate(pooled);
    if (poolPick.kind === 'picked') {
      const winner = pooled.find((c) => c.userId === poolPick.userId)!;
      const winnerTeam = projectTeams.find((pt) => pt.teamId === winner.teamId);
      await this.advanceTeamCursor(client, dto.projectId, winner.teamId);
      return {
        kind: 'telecaller',
        userId: poolPick.userId,
        resolution: { kind: 'auto-assign', userId: poolPick.userId },
        ownerType: 'TELECALLER',
        routing: {
          branch: 'team-telecaller',
          chosenTeamId: winner.teamId,
          previousLastAssignedAt:
            winnerTeam?.lastAssignedAt === null || winnerTeam?.lastAssignedAt === undefined
              ? null
              : winnerTeam.lastAssignedAt.toISOString(),
          skipped,
        },
      };
    }

    // Why the pool could not serve this lead. Never silent - the audit log
    // carries a reason per team, so "leads stopped arriving" is answerable.
    for (const pt of poolTeams) {
      const inTeam = poolMembers.filter((m) => m.teamId === pt.teamId);
      skipped.push({
        teamId: pt.teamId,
        reason: inTeam.length === 0 ? 'no-telecallers' : 'at-capacity',
      });
    }

    // A manager-led team (auto-assign off) still receives work when the pool
    // cannot serve the lead: its own manager, in rotation order. This is the
    // safety net, not the main path - an auto-assign lead belongs to a
    // telecaller - and it keeps a mixed project from stranding leads while an
    // all-telecaller project never routes to a manager at all.
    for (const pt of orderTeamsForRotation(
      projectTeams.filter((team) => team.team.autoAssignLeads !== true),
    )) {
      const previous = pt.lastAssignedAt === null ? null : pt.lastAssignedAt.toISOString();
      const managerId = pt.team.managerId;
      if (managerId === null) {
        skipped.push({ teamId: pt.teamId, reason: 'no-manager' });
        continue;
      }
      if (!validManagerIds.has(managerId)) {
        skipped.push({ teamId: pt.teamId, reason: 'invalid-manager' });
        continue;
      }
      await this.advanceTeamCursor(client, dto.projectId, pt.teamId);
      return {
        kind: 'manager',
        userId: managerId,
        resolution: { kind: 'manager-owner', userId: managerId },
        ownerType: 'MANAGER',
        routing: {
          branch: 'team-manager',
          chosenTeamId: pt.teamId,
          previousLastAssignedAt: previous,
          skipped,
        },
      };
    }

    // No team can take the lead (no telecallers anywhere, every ON team at its
    // ceiling, or OFF teams without managers). Never silent: `skipped` lands in
    // the audit log with the branch.
    return creatingTeamManager('creating-team-fallback');
  }

  /**
   * Pick the creating team for a teamless ADMIN/OWNER by the project's
   * round-robin, so their leads do not all pile onto the oldest team's manager.
   *
   * Eligible: a team whose flag is ON (auto-assign then rotates itself), or an
   * OFF team whose manager really is a MANAGER. The first eligible team in
   * rotation order wins. For an OFF team the turn is consumed HERE (the
   * creating-team-off path does not advance the cursor); an ON team's turn is
   * consumed by resolveAutoAssign when it routes. Returns null when the project
   * has no usable linked team, and the caller keeps its oldest-team default.
   */
  private async pickRotationTeamId(
    client: PrismaClient,
    actor: JwtPayload,
    projectId: string,
  ): Promise<string | null> {
    await client.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${projectId}))`);
    const projectTeams = await client.projectTeam.findMany({
      where: { projectId, organizationId: actor.organizationId },
      select: {
        teamId: true,
        lastAssignedAt: true,
        team: { select: { autoAssignLeads: true, managerId: true, acceptsLeads: true } },
      },
    });
    if (projectTeams.length === 0) return null;
    const validManagers = await this.activeManagerIds(
      client,
      actor.organizationId,
      projectTeams.map((t) => t.team.managerId),
    );
    for (const pt of orderTeamsForRotation(projectTeams)) {
      // T-TEAM-LEADS-CLOSED (2026-12-04): a switched-off team is not a
      // destination, so the round-robin skips it entirely - including the
      // "land on the manager" path below.
      if (pt.team.acceptsLeads === false) continue;
      if (pt.team.autoAssignLeads === true) return pt.teamId;
      if (pt.team.managerId !== null && validManagers.has(pt.team.managerId)) {
        await this.advanceTeamCursor(client, projectId, pt.teamId);
        return pt.teamId;
      }
    }
    return null;
  }

  /** Is `userId` an existing MANAGER in this org? null -> false. */
  private async isActiveManager(
    client: PrismaClient,
    organizationId: string,
    userId: string | null,
  ): Promise<boolean> {
    if (userId === null) return false;
    return (await this.activeManagerIds(client, organizationId, [userId])).has(userId);
  }

  /** The subset of `ids` that are MANAGER users in this org. */
  private async activeManagerIds(
    client: PrismaClient,
    organizationId: string,
    ids: ReadonlyArray<string | null>,
  ): Promise<Set<string>> {
    const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
    if (wanted.length === 0) return new Set();
    const rows = await client.user.findMany({
      where: { id: { in: wanted }, organizationId, role: 'MANAGER' },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Advance the round-robin cursor for (project, team). ProjectTeam writes are
   * ADMIN-only under RLS, so this goes through the SECURITY DEFINER function
   * from migration 20261008150000_project_team_round_robin (org-scoped via the
   * app.user_org_id GUC) rather than a plain UPDATE that would match zero rows.
   */
  private async advanceTeamCursor(
    client: PrismaClient,
    projectId: string,
    teamId: string,
  ): Promise<void> {
    await client.$executeRaw(
      Prisma.sql`SELECT advance_project_team_cursor(${projectId}, ${teamId})`,
    );
  }

  private async assertCanEditLead(
    tx: PrismaClient,
    actor: JwtPayload,
    ownerId: string,
    coOwnerId: string | null | undefined,
    teamId: string,
  ): Promise<void> {
    if (await this.canActOnLead(tx, actor, { ownerId, coOwnerId, teamId })) return;
    if (actor.role === 'TELECALLER' || actor.role === 'SALES_EXEC') {
      // Owner or co-owner of the lead can edit it (option B: co-owner
      // gets full view + work).
      if (actor.sub === ownerId || actor.sub === coOwnerId) return;
    }
    throw new ForbiddenException('You cannot edit this lead');
  }

  /**
   * Everyone who should hear about a change to this lead (2026-12-10): the
   * owner, the co-owner, the manager of the team the lead sits in, and the
   * managers of the teams the owner belongs to.
   *
   * Resolved in SQL rather than with four Prisma reads because a telecaller
   * cannot read other users' `TeamMember` rows under RLS: from inside their
   * transaction the "managers of the owner's teams" query returns zero rows and
   * the manager is silently dropped. `lead_notification_audience` is SECURITY
   * DEFINER and scoped to `app.user_org_id`, so it answers for any lead in the
   * caller's org and for nothing outside it.
   *
   * Never throws: an audience lookup that fails costs a notification, not a
   * lead write. Returns [] instead.
   */
  private async leadAudience(actor: JwtPayload, leadId: string): Promise<string[]> {
    return resolveLeadAudience(this.client, rlsContextFrom(actor), leadId);
  }

  /**
   * The manager half of a lead event (2026-12-10).
   *
   * `holders` are the people who already got a holder-specific message (owner,
   * co-owner, new assignee); `except` is the acting user. Both are subtracted
   * from the audience, so nobody gets the same event twice and a manager is
   * never told about their own action - the owner's call: "yes to every change
   * by their team members, no to a manager being notified of their own actions".
   *
   * Fire-and-forget by design: called with `void` from write paths that must not
   * wait on the notification subsystem.
   */
  private async announceToSupervisors(
    actor: JwtPayload,
    leadId: string,
    holders: ReadonlyArray<string | null | undefined>,
    payload: { type: string; title: string; body: string },
  ): Promise<void> {
    if (this.notifications === undefined) return;
    const skip = new Set<string>(
      [...holders, actor.sub].filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const audience = await this.leadAudience(actor, leadId);
    for (const recipient of audience) {
      if (skip.has(recipient)) continue;
      this.emitBestEffort(recipient, { ...payload, leadId });
    }
  }

  /**
   * Awaitable emit for paths that want the bell row to exist by the time the
   * call returns (the edit fan-out, 2026-12-10). Still never throws: a failed
   * notification must not fail the lead write it describes.
   */
  private async emitNow(
    recipientSub: string,
    payload: { type: string; title: string; body: string; leadId?: string },
  ): Promise<void> {
    if (this.notifications === undefined) return;
    try {
      await this.notifications.emit(recipientSub, payload);
    } catch (error: unknown) {
      this.logger.warn(
        `lead notification "${payload.type}" to ${recipientSub} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Best-effort notification emit (rule 7j). Never throws to the caller:
   * a notification failure must not break the lead write path. No-ops when
   * the notifications dep is absent (test harness) or emit throws.
   */
  private emitBestEffort(
    recipientSub: string,
    payload: { type: string; title: string; body: string; leadId?: string },
  ): void {
    if (this.notifications === undefined) return;
    try {
      void this.notifications
        .emit(recipientSub, payload)
        .catch((error: unknown) =>
          this.logger.warn(
            `lead notification "${payload.type}" to ${recipientSub} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
    } catch (error: unknown) {
      // Best-effort by design (rule 7j), but never silent: a swallowed failure
      // is how "the manager was never notified" survives for months.
      this.logger.warn(
        `lead notification "${payload.type}" to ${recipientSub} threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/**
 * Escape the LIKE metacharacters in a user-supplied term. Without this a search
 * for `_` matches every row. Postgres treats backslash as the LIKE escape by
 * default, so no ESCAPE clause is needed.
 */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Operator-facing wording for a booking status inside the delete refusal.
 * "TOKEN" means nothing to a sales manager; "token paid" does.
 */
function liveBookingStatusLabel(status: string): string {
  switch (status) {
    case 'HOLD':
      return 'on hold';
    case 'TOKEN':
      return 'token paid';
    case 'APPROVED':
      return 'approved';
    default:
      return status.toLowerCase();
  }
}
