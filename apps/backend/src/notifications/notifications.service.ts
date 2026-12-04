// Notifications service - REST surface for the in-app inbox.
//
// T-NOTIF (2026-09-07): replaces the Phase-1 stub. The web page
// already wires to GET /api/notifications and PATCH
// /api/notifications/mark-read via useNotifications +
// useMarkNotificationsRead; this module lights them up.
//
// RLS: owner-only SELECT/UPDATE/DELETE policies gate correctly
// (see packages/database/prisma/rls/policies.sql - the
// notification_select_owner / notification_update_owner /
// notification_delete_owner trio). The notification_insert_owner
// policy (added in commit a905d1c) lets a user write their own
// notifications. No new policy needed for T-NOTIF.
//
// Write paths (all inside `withRlsContext`):
//   - markRead: updateMany({id: {in: ids}, userId: actor.sub, read: false})
//     → {read: true}. RLS UPDATE policy gates via userId match.
//   - markAllRead: same as markRead but with empty ids (we update
//     every unread row the actor owns).
//
// The notification emit (creating a new Notification row) happens
// elsewhere - this module only READS + MARKS. The AuditLog row is
// written on every markRead mutation for the demo trail.
import { LEAD_IN_ACTIVE_PROJECT } from '../common/soft-delete-filters';
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { rlsContextFrom, withRlsContext, type PrismaClient } from '@shadhil/database';
import type { JwtPayload } from '@shadhil/auth';
import {
  notificationTypesHiddenFrom,
  ORG_LEVEL_NOTIFICATION_TYPES,
  type MarkReadDto,
  type NotificationFilterDto,
} from '@shadhil/api-types';

import { cronContextFor } from '../common/cron-orgs';
import { PrismaService } from '../prisma/prisma.module';
import { PushService } from '../push/push.service';
import { isSiteOnlyRole } from '../users/roles';

/** Site-update notification types are all `progress.*` (photo / assigned / unassigned). */
const SITE_ONLY_TYPE_PREFIX = 'progress';

/**
 * Wire shape returned by every endpoint. Matches the
 * NotificationEvent schema in packages/api-types/src/notifications.ts
 * - the web app reads these fields off `query.data` in
 * apps/web/src/app/(app)/notifications/page.tsx.
 */
export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string;
  leadId: string | null;
  /**
   * Site-update notifications (2026-11-08) anchor to a UNIT, not a lead: the
   * inbox's project filter must be able to see them or they are inserted and
   * immediately invisible.
   */
  unitId: string | null;
  /** Project this row belongs to; null for org-level events and legacy rows. */
  projectId: string | null;
  read: boolean;
  createdAt: string;
}

export type NotificationListResult = {
  total: number;
  unread: number;
  rows: NotificationRow[];
};

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    // @Optional() (rule 7h): the push dep is best-effort. Existing test
    // factories construct NotificationsService with one arg; optional keeps
    // them green. Production DI resolves via @Global() PushModule.
    @Optional()
    @Inject(PushService)
    private readonly push?: PushService,
  ) {}

  private get client(): PrismaClient {
    return this.prismaService.$client;
  }

  /**
   * GET /api/notifications?unreadOnly=true - current user's
   * notifications, newest first. The notification_select_owner RLS
   * policy limits visibility to the actor's own rows; no extra
   * role-scoping needed.
   */
  async list(actor: JwtPayload, dto: NotificationFilterDto): Promise<NotificationListResult> {
    const baseWhere: Record<string, unknown> = {};
    if (dto.unreadOnly) baseWhere['read'] = false;
    // ENGINEER is site-only (issue #7): their inbox carries progress.* rows
    // (photo / assigned / unassigned) and nothing else, whatever filter they
    // send. Mirrors isSiteOnlyRole in apps/web/src/lib/session.ts. A UI filter
    // is a courtesy; this is the wall.
    const siteOnly = isSiteOnlyRole(actor.role);
    if (siteOnly) {
      baseWhere['type'] = { startsWith: SITE_ONLY_TYPE_PREFIX };
    } else {
      if (dto.type !== undefined) baseWhere['type'] = dto.type;
      // Prefix filter (e.g. 'lead' → lead.created, lead.transition).
      // Enables the Leads/Bookings/Visits tabs, which each span multiple
      // concrete notification types.
      if (dto.typePrefix !== undefined && dto.typePrefix.length > 0) {
        baseWhere['type'] = { startsWith: dto.typePrefix };
      }
    }

    // ADMIN-ONLY TYPES (2026-11-21): a non-admin is never served an
    // `feedback.created` row, whatever filters they send. The audience is
    // resolved at emit time, but a Notification row is keyed by `userId` and
    // outlives the role that earned it - a demoted ADMIN would otherwise keep
    // seeing (and badging) rows whose only destination 403s for them.
    //
    // Expressed as NOT.type.in (not type.notIn) on purpose: `type` is already
    // used above for the type / typePrefix filter, and a second `type` key on
    // the same object would silently clobber one of them. `NOT` is a separate
    // top-level key, so it ANDs cleanly with whatever the tabs asked for.
    const hiddenTypes = notificationTypesHiddenFrom(actor.role);
    if (hiddenTypes !== null) {
      baseWhere['NOT'] = { type: { in: hiddenTypes } };
    }
    // T-ProjectSwitch: scope the inbox to the active project via the related
    // lead. Notification has NO `lead` relation field (only leadId), so
    // resolve the project's lead ids first (RLS-filtered) and narrow with
    // leadId IN.
    //
    // 2026-11-08: a site-update notification has NO lead - it anchors to the
    // unit that was photographed - so the narrowing is
    // `leadId IN (...) OR unitId IN (project's unit ids)`. Without the second
    // arm those rows are inserted and then permanently invisible under the
    // active-project filter the notifications page always sends. Nothing else
    // in this `where` uses a top-level OR, so there is no clobber risk.
    // A notification with NEITHER a lead nor a unit stays hidden under a
    // project filter (system events are not project work) - pinned by test.
    //
    // 2026-11-21: org-level types are the documented EXCEPTION. `feedback.created`
    // belongs to the organization, not to a project, so the third arm below keeps
    // it visible. ORG_LEVEL_NOTIFICATION_TYPES lives in @shadhil/api-types so the
    // web's link resolver reads the same array - drift would surface as an
    // invisible row or a dead link, never as an error.
    if (dto.projectId !== undefined) {
      const [projectLeads, projectUnits] = await Promise.all([
        withRlsContext(this.client, rlsContextFrom(actor), (tx) =>
          (tx as unknown as PrismaClient).lead.findMany({
            // T-SOFT-DELETE (2026-10-01): the project filter is expressed as
            // "notifications for this project's leads", so a lead on a
            // soft-deleted project must not pull its notifications back in.
            where: { projectId: dto.projectId, ...LEAD_IN_ACTIVE_PROJECT },
            select: { id: true },
          }),
        ),
        // project_unit_ids() is SECURITY DEFINER: an engineer who was just
        // unassigned can no longer read the Unit row (RLS), but must still see
        // the "villa reassigned" notification anchored to it.
        withRlsContext(
          this.client,
          rlsContextFrom(actor),
          (tx) =>
            (tx as unknown as PrismaClient).$queryRaw<{ project_unit_ids: string }[]>`
            SELECT project_unit_ids(${dto.projectId}) AS project_unit_ids
          `,
        ),
      ]);
      baseWhere['OR'] = [
        // Fast path (2026-11-23): the column written at emit time.
        { projectId: dto.projectId },
        // Both id-set arms STAY. They are not redundant with the column: a lead
        // can be handed to another project after the notification was written,
        // and the reader who opens it now works in the NEW project. Following
        // the lead is the correct behaviour, so the column is an extra match,
        // never a replacement.
        { leadId: { in: projectLeads.map((l: { id: string }) => l.id) } },
        { unitId: { in: projectUnits.map((u) => u.project_unit_ids) } },
        // Org-level events carry neither anchor; keep them reachable.
        { type: { in: [...ORG_LEVEL_NOTIFICATION_TYPES] } },
      ];
    }

    const where = baseWhere;

    // Run the three reads IN PARALLEL, each in its OWN withRlsContext
    // transaction. @prisma/adapter-pg pins ONE pooled pg client per
    // transaction, so concurrent `.query()` calls inside a SINGLE transaction
    // hit the same pinned client and trip pg's "client.query() while already
    // executing" deprecation (pg@9 will throw). Firing each query in its own
    // transaction lets them grab DIFFERENT pooled connections - genuinely
    // parallel AND warning-free.
    const [rows, total, unread] = await Promise.all([
      withRlsContext(this.client, rlsContextFrom(actor), (tx) =>
        (tx as unknown as PrismaClient).notification.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take: dto.limit,
          skip: dto.offset,
          select: {
            id: true,
            type: true,
            title: true,
            body: true,
            leadId: true,
            unitId: true,
            projectId: true,
            read: true,
            createdAt: true,
          },
        }),
      ),
      withRlsContext(this.client, rlsContextFrom(actor), (tx) =>
        (tx as unknown as PrismaClient).notification.count({ where }),
      ),
      withRlsContext(this.client, rlsContextFrom(actor), (tx) =>
        (tx as unknown as PrismaClient).notification.count({
          // Same type clamp as the list, or the bell badge would count rows
          // the list refuses to show. The triage-only exclusion matters most
          // here: a demoted ADMIN or MANAGER must not carry a badge for rows
          // they can no longer open. Both clauses compose - they are different
          // axes (which types this ROLE works on vs which types only the triage
          // roles - MANAGER, ADMIN, OWNER - may see).
          where: {
            read: false,
            ...(siteOnly ? { type: { startsWith: SITE_ONLY_TYPE_PREFIX } } : {}),
            ...(hiddenTypes !== null ? { NOT: { type: { in: hiddenTypes } } } : {}),
          },
        }),
      ),
    ]);

    return {
      total,
      unread,
      rows: rows.map((r) => ({
        id: r.id,
        type: r.type,
        title: r.title,
        body: r.body,
        leadId: r.leadId,
        unitId: r.unitId,
        projectId: r.projectId,
        read: r.read,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /**
   * PATCH /api/notifications/mark-read - mark a batch (or all, when
   * the IDs array is empty) of the actor's notifications as read.
   * Returns the number of rows updated.
   */
  async markRead(actor: JwtPayload, dto: MarkReadDto): Promise<{ updated: number }> {
    return withRlsContext(this.client, rlsContextFrom(actor), async (tx) => {
      const where: Record<string, unknown> = {
        userId: actor.sub,
        read: false,
      };
      // Empty array = "mark all". Otherwise narrow to the listed
      // ids (the IN clause also serves as the audit boundary).
      if (dto.notificationIds.length > 0) {
        where['id'] = { in: dto.notificationIds };
      } else if (isSiteOnlyRole(actor.role)) {
        // "Mark all" for an engineer covers only the rows they can see.
        where['type'] = { startsWith: SITE_ONLY_TYPE_PREFIX };
      }

      const result = await (tx as unknown as PrismaClient).notification.updateMany({
        where,
        data: { read: true },
      });

      await (tx as unknown as PrismaClient).auditLog.create({
        data: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          action: 'notification.markRead',
          entityType: 'Notification',
          entityId: 'batch',
          after: {
            updated: result.count,
            scope: dto.notificationIds.length === 0 ? 'all-unread' : 'specified',
          },
          reason: `Marked ${result.count} notifications as read by ${actor.email} (${actor.role})`,
        },
      });

      return { updated: result.count };
    });
  }

  /**
   * Service hook for emitting a new notification. Other modules
   * (leads, visits, bookings) call this when an event happens that
   * should land in the recipient's inbox.
   *
   * Audit row written alongside the notification row (the prompt
   * specifies notification emit = auditable event).
   *
   * The notification_insert_owner RLS policy requires userId =
   * app.user_id. The caller passes the recipient's userId; the actor
   * here is the system, so we set app.user_id = recipient.sub. This
   * means the actor's identity in the audit row is the recipient, not
   * the originator - a downstream module can pass originatorSub
   * separately if it wants a different audit attribution. For Pass 1
   * we use the recipient (matches the "owner writes their own
   * notification" RLS intent).
   */
  async emit(
    recipientSub: string,
    payload: {
      type: string;
      title: string;
      body: string;
      leadId?: string;
      /** Site-update notifications (2026-11-08) anchor to a unit instead of a
       *  lead: an engineer photographs a villa, not a buyer's enquiry. */
      unitId?: string;
      /**
       * The project this row belongs to (2026-11-23). Written to the column the
       * inbox filters on. Optional: when omitted it is resolved from leadId or
       * unitId, so no caller has to know the shape of the anchor.
       */
      projectId?: string;
      /** Present for booking notifications so the push deep-links to the
       *  booking page (`/bookings/{bookingId}`) rather than the lead's. */
      bookingId?: string;
      /**
       * Explicit app-route deep link for notifications with NO lead/unit/booking
       * anchor (org-level events such as `feedback.created`, 2026-11-21). When
       * present it wins over every derived link below - the emitter already knows
       * the destination, so guessing from an id would send the reader elsewhere.
       * The href is also carried into the web push payload.
       */
      href?: string;
      /** Tenant of the recipient. Optional: when omitted it is read from the
       *  recipient's own User row, never from PUBLIC_ORG_ID (T-CRON-MULTITENANT). */
      organizationId?: string;
    },
  ): Promise<NotificationRow> {
    if (recipientSub.trim().length === 0) {
      throw new BadRequestException('recipientSub is required');
    }
    const organizationId = payload.organizationId ?? (await this.resolveRecipientOrg(recipientSub));
    const projectId = await this.resolveProjectId(recipientSub, organizationId, payload);
    return withRlsContext(
      this.client,
      { userId: recipientSub, role: 'TELECALLER', organizationId },
      async (tx) => {
        const created = await (tx as unknown as PrismaClient).notification.create({
          data: {
            userId: recipientSub,
            organizationId,
            type: payload.type,
            title: payload.title,
            body: payload.body,
            ...(payload.leadId !== undefined ? { leadId: payload.leadId } : {}),
            ...(payload.unitId !== undefined ? { unitId: payload.unitId } : {}),
            ...(projectId !== null ? { projectId } : {}),
            read: false,
          },
          select: {
            id: true,
            type: true,
            title: true,
            body: true,
            leadId: true,
            unitId: true,
            projectId: true,
            read: true,
            createdAt: true,
          },
        });

        await (tx as unknown as PrismaClient).auditLog.create({
          data: {
            userId: recipientSub,
            organizationId,
            action: 'notification.emit',
            entityType: 'Notification',
            entityId: created.id,
            after: {
              type: created.type,
              leadId: created.leadId,
              unitId: created.unitId,
            },
            reason: `Notification "${created.type}" emitted to user ${recipientSub}`,
          },
        });

        // Fire a web push alongside the in-app notification (best-effort).
        this.pushBestEffort(recipientSub, {
          title: created.title,
          body: created.body,
          leadId: created.leadId ?? undefined,
          unitId: created.unitId ?? undefined,
          bookingId: payload.bookingId,
          href: payload.href,
          organizationId,
        });

        return {
          id: created.id,
          type: created.type,
          title: created.title,
          body: created.body,
          leadId: created.leadId,
          unitId: created.unitId,
          projectId: created.projectId,
          read: created.read,
          createdAt: created.createdAt.toISOString(),
        };
      },
    );
  }

  /**
   * The project a notification belongs to (2026-11-23).
   *
   * An explicit `projectId` wins. Otherwise it follows the anchor: lead ->
   * project, unit -> phase -> project. Best-effort by design - a row whose
   * anchor has been deleted keeps NULL and behaves exactly as it did before the
   * column existed (visible in the unfiltered inbox, hidden under a project
   * filter), because a notification failing to emit would be worse.
   *
   * Read under the RECIPIENT's context: if they cannot see the lead, they have
   * no business carrying a project id for it.
   */
  private async resolveProjectId(
    recipientSub: string,
    organizationId: string,
    payload: { leadId?: string; unitId?: string; projectId?: string },
  ): Promise<string | null> {
    if (payload.projectId !== undefined) return payload.projectId;
    if (payload.leadId === undefined && payload.unitId === undefined) return null;
    try {
      return await withRlsContext(
        this.client,
        { userId: recipientSub, role: 'TELECALLER', organizationId },
        async (tx) => {
          const client = tx as unknown as PrismaClient;
          if (payload.leadId !== undefined) {
            const lead = await client.lead.findFirst({
              where: { id: payload.leadId, organizationId },
              select: { projectId: true },
            });
            if (lead !== null) return lead.projectId;
          }
          if (payload.unitId !== undefined) {
            const unit = await client.unit.findFirst({
              where: { id: payload.unitId, organizationId },
              select: { phase: { select: { projectId: true } } },
            });
            return unit?.phase.projectId ?? null;
          }
          return null;
        },
      );
    } catch {
      return null;
    }
  }

  /**
   * The recipient's organization, read from their own User row. User has no
   * RLS, so the bare client is correct here. A missing user or one without an
   * org is a caller bug and fails loudly rather than guessing a tenant.
   */
  private async resolveRecipientOrg(recipientSub: string): Promise<string> {
    const user = await this.client.user.findUnique({
      where: { id: recipientSub },
      select: { organizationId: true },
    });
    if (user === null || user.organizationId.length === 0) {
      throw new BadRequestException(
        `Cannot resolve the organization for notification recipient ${recipientSub}`,
      );
    }
    return user.organizationId;
  }

  /**
   * Best-effort web push alongside an in-app notification (rule 7j). Never
   * throws to the caller. No-ops when the push dep is absent (test harness)
   * or push is disabled (no VAPID keys).
   *
   * The deep-link URL is the app's REAL route, resolved server-side from the
   * notification's entity (lead -> project -> org, or booking -> lead's
   * project/org for booking notifications). NOT a bare `/leads/{id}` or
   * `/bookings/{id}`, which the app doesn't route. Falls back to '/' when the
   * entity can't be resolved so a click still lands somewhere safe.
   */
  private pushBestEffort(
    recipientSub: string,
    payload: {
      title: string;
      body: string;
      leadId?: string;
      unitId?: string;
      bookingId?: string;
      /** Pre-resolved app route (org-level events). Wins over every derivation. */
      href?: string;
      organizationId: string;
    },
  ): void {
    if (this.push === undefined) return;
    try {
      void (async () => {
        const url =
          payload.href !== undefined && payload.href.length > 0
            ? payload.href
            : payload.bookingId !== undefined
              ? await this.resolveBookingDeepLink(
                  payload.organizationId,
                  payload.leadId,
                  payload.bookingId,
                )
              : payload.leadId !== undefined
                ? await this.resolveLeadDeepLink(payload.organizationId, payload.leadId)
                : payload.unitId !== undefined
                  ? await this.resolveUnitDeepLink(payload.organizationId, payload.unitId)
                  : undefined;
        await this.push
          ?.sendToUser(
            recipientSub,
            { title: payload.title, body: payload.body, url },
            payload.organizationId,
          )
          .catch(() => undefined);
      })().catch(() => undefined);
    } catch {
      // swallow - best-effort
    }
  }

  /** Resolve the site page deep-link for a unit, or '/' if unresolvable. */
  private async resolveUnitDeepLink(organizationId: string, unitId: string): Promise<string> {
    try {
      const unit = await withRlsContext(this.client, cronContextFor(organizationId), (tx) =>
        (tx as unknown as PrismaClient).unit.findUnique({
          where: { id: unitId },
          select: {
            phase: { select: { project: { select: { slug: true } } } },
            organization: { select: { slug: true } },
          },
        }),
      );
      const orgSlug = unit?.organization?.slug;
      const projectSlug = unit?.phase?.project?.slug;
      if (orgSlug === undefined || projectSlug === undefined) return '/';
      return `/${orgSlug}/projects/${projectSlug}/site/${unitId}`;
    } catch {
      return '/';
    }
  }

  /** Resolve the app-route deep-link for a lead, or '/' if unresolvable. */
  private async resolveLeadDeepLink(organizationId: string, leadId: string): Promise<string> {
    try {
      // RLS: the lead read MUST run inside withRlsContext, or the bare client's
      // session GUCs (app.user_* ) are all NULL and no SELECT policy matches -
      // findUnique returns null and every push falls back to '/'. We read as
      // CRON_SERVICE (the org-scoped service-account bypass: policies on Lead,
      // Organization, Project all admit role=CRON_SERVICE within the org) so
      // the deep-link resolves identically no matter who the recipient is -
      // a TELECALLER/MANAGER/OWNER context would only see leads their own role
      // policy admits, which is the wrong gate for building a push link.
      const lead = await withRlsContext(this.client, cronContextFor(organizationId), (tx) =>
        (tx as unknown as PrismaClient).lead.findUnique({
          where: { id: leadId },
          select: {
            project: { select: { slug: true } },
            organization: { select: { slug: true } },
          },
        }),
      );
      const orgSlug = lead?.organization?.slug;
      const projectSlug = lead?.project?.slug;
      if (orgSlug === undefined || projectSlug === undefined) return '/';
      return `/${orgSlug}/projects/${projectSlug}/leads/${leadId}`;
    } catch {
      return '/';
    }
  }

  /** Resolve the app-route deep-link for a booking, or '/' if unresolvable.
   *  Booking rows have no CRON_SERVICE SELECT policy, so the org+project slugs
   *  are derived from the booking's lead (which CRON_SERVICE can read) - no new
   *  RLS policy needed. Falls back to the lead page if the booking's lead is
   *  missing but the booking id is still present. */
  private async resolveBookingDeepLink(
    organizationId: string,
    leadId: string | undefined,
    bookingId: string,
  ): Promise<string> {
    const orgSlug =
      leadId !== undefined ? await this.resolveLeadOrgProjectSlugs(organizationId, leadId) : null;
    if (orgSlug !== null && orgSlug.orgSlug !== undefined && orgSlug.projectSlug !== undefined) {
      return `/${orgSlug.orgSlug}/projects/${orgSlug.projectSlug}/bookings/${bookingId}`;
    }
    if (leadId !== undefined) {
      const fallback = await this.resolveLeadDeepLink(organizationId, leadId);
      if (fallback !== '/') return fallback;
    }
    return '/';
  }

  /** Resolve a lead's org + project slugs via CRON_SERVICE context (or null). */
  private async resolveLeadOrgProjectSlugs(
    organizationId: string,
    leadId: string,
  ): Promise<{ orgSlug?: string; projectSlug?: string } | null> {
    try {
      const lead = await withRlsContext(this.client, cronContextFor(organizationId), (tx) =>
        (tx as unknown as PrismaClient).lead.findUnique({
          where: { id: leadId },
          select: {
            project: { select: { slug: true } },
            organization: { select: { slug: true } },
          },
        }),
      );
      return {
        orgSlug: lead?.organization?.slug,
        projectSlug: lead?.project?.slug,
      };
    } catch {
      return null;
    }
  }
}
