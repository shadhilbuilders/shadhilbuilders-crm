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
import type { JwtPayload } from '@shadhil/auth';
import type { TelephonyDutyState } from '@shadhil/api-types';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { rlsContextFrom, withRlsContext } from '@shadhil/database';

import { PrismaService } from '../prisma/prisma.module';

/** Call states that mean "a call is live right now". Mirrors calls.service. */
const ACTIVE_STATUSES = ['INITIATING', 'RINGING', 'ANSWERED'] as const;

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
