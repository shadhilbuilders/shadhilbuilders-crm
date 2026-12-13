// The shared FreJun account and who is holding it (T-FREJUN-ROTA, 2026-12-12).
//
// WHY THIS IS NOT A NUMBER SWAP: verified against the live account on
// 2026-12-12. On an INR plan FreJun refuses placement outright when browser
// calling is off ("Browser calling license is required for INR subscription plan
// and browser calling must be enabled"), and with it on but nobody signed in,
// the call is created and ends in the same millisecond. The agent leg is a
// browser softphone session; there is no mobile leg to point at a person.
//
// So the account is shared by LOGIN: whoever is on duty signs into the one
// FreJun account and takes the calls. This service is the organization's record
// of who that is, and it makes no vendor call at all. Writing a claim we cannot
// make true is worse than saying plainly that the login does the routing.
//
// WHY THIS SHAPE SURVIVES SEATS PER PERSON: `resolveAgentId` reads
// `User.frejunAgentId` first and only falls back to the seat. The day each
// telecaller gets their own FreJun user, an admin fills that field, the person
// leaves the shared account, and `sharedSeatInUse` goes false on its own.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { JwtPayload } from '@shadhil/auth';
import type { TelephonyDutyState, TelephonySeatState } from '@shadhil/api-types';
import {
  SEAT_ANSWERED_MAX_AGE_MS,
  SEAT_INITIATING_MAX_AGE_MS,
  SEAT_RINGING_MAX_AGE_MS,
} from '@shadhil/api-types';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { rlsContextFrom, withRlsContext, type PrismaClient } from '@shadhil/database';

import { forEachOrganization } from '../common/cron-orgs';
import { PrismaService } from '../prisma/prisma.module';

/** Call states that mean "a call is live right now". Mirrors calls.service. */
const ACTIVE_STATUSES = ['INITIATING', 'RINGING', 'ANSWERED'] as const;

/**
 * Statuses that occupy the line (T-SEAT-LOCK, 2026-12-12). Exported so the
 * placement guard and this service cannot drift apart on what "live" means.
 */
export const LIVE_CALL_STATUSES = ACTIVE_STATUSES;

/**
 * The oldest start time still counted as live, PER STATUS (2026-12-13).
 *
 * A single bound could not be right for both a dial that never rang and a
 * conversation in progress - see the constants in @shadhil/api-types for the
 * measurements that forced the split. Anything reading "is the line free" must
 * use this, and the SQL helper app_seat_live_call() takes the same three bounds.
 */
export const LIVE_STATUS_MAX_AGE_MS = {
  INITIATING: SEAT_INITIATING_MAX_AGE_MS,
  RINGING: SEAT_RINGING_MAX_AGE_MS,
  ANSWERED: SEAT_ANSWERED_MAX_AGE_MS,
} as const;

/** The oldest start time still counted as live for one status. */
export function liveCutoffFor(
  status: (typeof ACTIVE_STATUSES)[number],
  now: number = Date.now(),
): Date {
  return new Date(now - LIVE_STATUS_MAX_AGE_MS[status]);
}

/**
 * Which provider id a call from this actor should use, and whether it came from
 * the shared account. A personal id always wins: that is the adoption path.
 */
export type AgentResolution = {
  agentId: string | null;
  /** True when the id came from the org's shared seat rather than this user. */
  shared: boolean;
};

const EMPTY_STATE: TelephonyDutyState = {
  seatAgentId: null,
  seatEmail: null,
  dutyUserId: null,
  dutyUserName: null,
  dutyUserPhone: null,
  markedAt: null,
  sharedSeatInUse: false,
  perAgentCount: 0,
};

/**
 * One row of `app_seat_live_call(p_max_age_ms)`, the SECURITY DEFINER helper that
 * answers "is the shared line taken" without depending on the caller's own call
 * policy. Column names come back snake_case from SQL.
 */
type LiveSeatRow = {
  call_id: string;
  user_id: string | null;
  user_name: string | null;
  lead_id: string;
  lead_name: string | null;
  direction: string;
  started_at: Date;
};

@Injectable()
export class FrejunSeatService {
  private readonly logger = new Logger(FrejunSeatService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * The agent id for a call placed by `actor`.
   *
   * Deliberately not cached: a personal id filled in takes effect on the next
   * call, which is what an admin expects after saving.
   */
  async resolveAgentId(actor: JwtPayload): Promise<AgentResolution> {
    return withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: actor.sub },
        select: { frejunAgentId: true },
      });
      const personal = user?.frejunAgentId ?? null;
      if (personal !== null && personal !== '') return { agentId: personal, shared: false };

      const org = await tx.organization.findUnique({
        where: { id: actor.organizationId },
        select: { telephonySeatAgentId: true },
      });
      const seat = org?.telephonySeatAgentId ?? null;
      return { agentId: seat !== null && seat !== '' ? seat : null, shared: true };
    });
  }

  /** What the rota card renders. Cheap enough to ask on every page load. */
  async state(actor: JwtPayload): Promise<TelephonyDutyState> {
    return withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      const org = await tx.organization.findUnique({
        where: { id: actor.organizationId },
        select: {
          telephonySeatAgentId: true,
          telephonySeatEmail: true,
          telephonyDutyUserId: true,
          telephonyDutyMarkedAt: true,
          telephonyDutyUser: { select: { name: true, phone: true } },
        },
      });
      if (org === null) return EMPTY_STATE;

      const [perAgentCount, unprovisioned] = await Promise.all([
        tx.user.count({ where: { deletedAt: null, frejunAgentId: { not: null } } }),
        tx.user.count({ where: { deletedAt: null, NOT: { frejunAgentId: { not: null } } } }),
      ]);

      return {
        seatAgentId: org.telephonySeatAgentId,
        seatEmail: org.telephonySeatEmail,
        dutyUserId: org.telephonyDutyUserId,
        dutyUserName: org.telephonyDutyUser?.name ?? null,
        dutyUserPhone: org.telephonyDutyUser?.phone ?? null,
        markedAt: org.telephonyDutyMarkedAt?.toISOString() ?? null,
        // The shared account only matters while somebody still dials through it.
        sharedSeatInUse:
          org.telephonySeatAgentId !== null && org.telephonySeatAgentId !== '' && unprovisioned > 0,
        perAgentCount,
      };
    });
  }

  /**
   * The call holding the shared account right now, if any (T-SEAT-LOCK).
   *
   * ASKS THE DATABASE, NOT THE ROW POLICY. `call_select_team` only lets a
   * TELECALLER see calls on leads they own, so a plain read from the caller's
   * context reports "free" while a colleague is mid-call - the exact blindness
   * that would leave the Call button enabled for the people this feature is for,
   * and leave the 409 guard blind with it. `app_seat_live_call` answers only this
   * question, scoped to the caller's own organization, and returns names and ids
   * with no phone number in sight.
   */
  async liveSeat(actor: JwtPayload): Promise<TelephonySeatState> {
    return withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      // The bounds travel as arguments so api-types stays the one place that
      // decides how long a silent call may hold the line, per status.
      const rows = await tx.$queryRaw<LiveSeatRow[]>`
        SELECT * FROM app_seat_live_call(
          ${SEAT_INITIATING_MAX_AGE_MS}::int,
          ${SEAT_RINGING_MAX_AGE_MS}::int,
          ${SEAT_ANSWERED_MAX_AGE_MS}::int
        )
      `;
      const row = rows[0];
      if (row === undefined) {
        return {
          busy: false,
          callId: null,
          userId: null,
          userName: null,
          leadId: null,
          leadName: null,
          direction: null,
          since: null,
        };
      }

      return {
        busy: true,
        callId: row.call_id,
        userId: row.user_id,
        userName: row.user_name,
        leadId: row.lead_id,
        leadName: row.lead_name,
        direction: row.direction === 'INBOUND' ? 'INBOUND' : 'OUTBOUND',
        since: row.started_at.toISOString(),
      };
    });
  }

  /**
   * The same question for a caller who is about to insert a Call row.
   *
   * Takes the transaction so the read sees the caller's own uncommitted rows,
   * and takes an org-scoped transaction lock first: two clicks 50ms apart would
   * otherwise both read "free" and both dial. The lock is only about one shared
   * line, so it disappears with the shared seat itself.
   */
  async liveSeatInTx(
    tx: { $queryRaw: PrismaClient['$queryRaw'] },
    organizationId: string,
  ): Promise<TelephonySeatState> {
    await (tx as unknown as PrismaClient).$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${organizationId}))
    `;
    const rows = await tx.$queryRaw<LiveSeatRow[]>`
      SELECT * FROM app_seat_live_call(
        ${SEAT_INITIATING_MAX_AGE_MS}::int,
        ${SEAT_RINGING_MAX_AGE_MS}::int,
        ${SEAT_ANSWERED_MAX_AGE_MS}::int
      )
    `;
    const row = rows[0];
    if (row === undefined) {
      return {
        busy: false,
        callId: null,
        userId: null,
        userName: null,
        leadId: null,
        leadName: null,
        direction: null,
        since: null,
      };
    }
    return {
      busy: true,
      callId: row.call_id,
      userId: row.user_id,
      userName: row.user_name,
      leadId: row.lead_id,
      leadName: row.lead_name,
      direction: row.direction === 'INBOUND' ? 'INBOUND' : 'OUTBOUND',
      since: row.started_at.toISOString(),
    };
  }

  /**
   * Release locks that no provider event will ever clear (T-SEAT-LOCK).
   *
   * The CRM can only learn that a call ended from a webhook. When one is lost -
   * or placement half-succeeds and the browser session never rings - the row
   * stays INITIATING/RINGING/ANSWERED and the whole office loses the dialler.
   *
   * SWEPT PER STATUS SINCE 2026-12-13, and it runs every minute rather than
   * every five. On the local stack a call sat INITIATING for ten minutes and the
   * Call button read "On a call" the whole time, because the sweep waited for one
   * blanket age bound; a call that has not even reached RINGING after 90 seconds
   * is dead and there is no reason to make the office wait. The old behaviour was
   * also unsafe in the other direction - an ANSWERED call past the same bound was
   * reaped while it was still being spoken.
   */
  @Cron('* * * * *')
  async reapAbandonedCalls(): Promise<void> {
    // Cutoffs are computed per status, so each row is judged by its own bound.
    const cutoffs = ACTIVE_STATUSES.map((status) => ({
      status,
      before: liveCutoffFor(status),
    }));
    try {
      const result = await forEachOrganization(
        this.prisma.$client,
        this.logger,
        'Abandoned-call sweep',
        async (ctx, organizationId) => {
          for (const { status, before } of cutoffs) {
            const swept = await withRlsContext(this.prisma.$client, ctx, (tx) =>
              tx.call.updateMany({
                where: {
                  organizationId,
                  status,
                  startedAt: { lt: before },
                },
                data: {
                  status: 'FAILED',
                  endedAt: new Date(),
                  failureReason:
                    status === 'ANSWERED'
                      ? 'The call passed the runaway bound with no call-end event from the provider.'
                      : 'No call event arrived from the provider, so the shared line was released.',
                },
              }),
            );
            if (swept.count > 0) {
              this.logger.warn(
                `Released ${swept.count} abandoned ${status} call(s) for organization ${organizationId}`,
              );
            }
          }
        },
      );
      if (result.failed > 0) {
        this.logger.error(`Abandoned-call sweep failed for ${result.failed} organization(s)`);
      }
    } catch (error) {
      this.logger.error(
        `Abandoned-call sweep could not run: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Record that `userId` is holding the shared FreJun session.
   *
   * No vendor call: the login is what routes a call, and pretending otherwise
   * would be the CRM claiming a state it cannot set. What is enforced is what
   * the CRM owns: who may mark it, that the person is a live member, that a seat
   * exists to share, and that nobody gets handed over mid-call.
   */
  async setDuty(actor: JwtPayload, userId: string): Promise<TelephonyDutyState> {
    if (actor.role !== 'ADMIN' && actor.role !== 'OWNER') {
      throw new ForbiddenException(
        'Only an organization admin or owner can change who is on duty. Ask an admin to make this change.',
      );
    }

    return withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      const org = await tx.organization.findUnique({
        where: { id: actor.organizationId },
        select: {
          telephonySeatAgentId: true,
          telephonySeatEmail: true,
          telephonyDutyUserId: true,
        },
      });
      if (org === null)
        throw new ConflictException({ code: 'ORG_NOT_FOUND', message: 'Organization not found' });
      if (org.telephonySeatAgentId === null || org.telephonySeatAgentId === '') {
        throw new ConflictException({
          code: 'TELEPHONY_SEAT_NOT_CONFIGURED',
          message:
            'No shared FreJun account is configured. Add the seat agent id and account email in Settings first.',
        });
      }

      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { name: true, deletedAt: true, frejunAgentId: true },
      });
      if (user === null || user.deletedAt !== null) {
        throw new ConflictException({
          code: 'DUTY_USER_NOT_FOUND',
          message: 'That person is not an active member of this organisation.',
        });
      }
      if (user.frejunAgentId !== null && user.frejunAgentId !== '') {
        // Not an error: their own seat already takes their calls, so marking them
        // on duty changes nothing for them. Worth a line in the log either way.
        this.logger.log(
          `Duty set to a user with a personal agent id (${user.frejunAgentId}); their own seat still wins`,
        );
      }

      const busy = await tx.call.findFirst({
        where: { status: { in: [...ACTIVE_STATUSES] } },
        select: { id: true },
      });
      if (busy !== null) {
        throw new ConflictException({
          code: 'CALL_IN_PROGRESS',
          message: 'A call is in progress. Change who is on duty once it ends.',
        });
      }

      const updated = await tx.organization.update({
        where: { id: actor.organizationId },
        data: { telephonyDutyUserId: userId, telephonyDutyMarkedAt: new Date() },
        select: {
          telephonyDutyUserId: true,
          telephonyDutyMarkedAt: true,
          telephonySeatAgentId: true,
          telephonySeatEmail: true,
          telephonyDutyUser: { select: { name: true, phone: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          organizationId: actor.organizationId,
          action: 'organization.telephony_duty_update',
          entityType: 'Organization',
          entityId: actor.organizationId,
          before: { telephonyDutyUserId: org.telephonyDutyUserId },
          after: { telephonyDutyUserId: userId },
          reason: `Shared FreJun session handed to ${user.name} (${actor.email})`,
        },
      });

      const [perAgentCount, unprovisioned] = await Promise.all([
        tx.user.count({ where: { deletedAt: null, frejunAgentId: { not: null } } }),
        tx.user.count({ where: { deletedAt: null, NOT: { frejunAgentId: { not: null } } } }),
      ]);

      return {
        seatAgentId: updated.telephonySeatAgentId,
        seatEmail: updated.telephonySeatEmail,
        dutyUserId: updated.telephonyDutyUserId,
        dutyUserName: updated.telephonyDutyUser?.name ?? null,
        dutyUserPhone: updated.telephonyDutyUser?.phone ?? null,
        markedAt: updated.telephonyDutyMarkedAt?.toISOString() ?? null,
        sharedSeatInUse:
          updated.telephonySeatAgentId !== null &&
          updated.telephonySeatAgentId !== '' &&
          unprovisioned > 0,
        perAgentCount,
      };
    });
  }
}
