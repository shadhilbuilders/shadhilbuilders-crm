// The shared FreJun seat and its rota (T-FREJUN-ROTA, 2026-12-12).
//
// A FreJun user is a paid seat, and the agent leg of a call is addressed by that
// user's `user_id`. One seat therefore serves the whole org only while one
// telecaller dials at a time, and the seat's registered mobile decides whose
// phone rings. That is the whole idea here: the rota moves the seat's number to
// whoever is on duty.
//
// WHY THIS SHAPE SURVIVES SEATS PER PERSON: `resolveAgentId` reads
// `User.frejunAgentId` first and only falls back to the seat. The day each
// telecaller gets their own FreJun user, an admin fills that field and the
// person stops using the rota. Nothing in this file has to change, and nothing
// has to be un-built; `sharedSeatInUse` simply reports false once nobody is
// left on the shared seat.
//
// WHY THE PROVIDER CALL COMES FIRST: the CRM must never show "Priya is on duty"
// while FreJun still rings Rahul's phone. So the vendor is told first and the
// row is written only after it agrees. A failed sync leaves the previous rota
// intact and surfaces the vendor's own sentence.
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { JwtPayload } from '@shadhil/auth';
import type { TelephonyDutyState } from '@shadhil/api-types';
import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { rlsContextFrom, withRlsContext } from '@shadhil/database';

import { PrismaService } from '../prisma/prisma.module';
import { toFrejunE164 } from './frejun.provider';
import { TELEPHONY_PROVIDER, TelephonyError, type TelephonyProvider } from './telephony.provider';

/** Call states that mean "the seat is busy right now". Mirrors calls.service. */
const ACTIVE_STATUSES = ['INITIATING', 'RINGING', 'ANSWERED'] as const;

/**
 * Which provider id a call from this actor should use, and whether it came from
 * the shared seat. A personal id always wins: that is the adoption path.
 */
export type AgentResolution = {
  agentId: string | null;
  /** True when the id came from the org's shared seat rather than this user. */
  shared: boolean;
};

@Injectable()
export class FrejunSeatService {
  private readonly logger = new Logger(FrejunSeatService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TELEPHONY_PROVIDER) private readonly provider: TelephonyProvider,
  ) {}

  /**
   * The agent id for a call placed by `actor`.
   *
   * Deliberately not cached: a seat handed over or a personal id filled in takes
   * effect on the next call, which is what an admin expects after saving.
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

  /** What the rota screen renders. Cheap enough to ask on every page load. */
  async state(actor: JwtPayload): Promise<TelephonyDutyState> {
    return withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      const org = await tx.organization.findUnique({
        where: { id: actor.organizationId },
        select: {
          telephonySeatAgentId: true,
          telephonySeatEmail: true,
          telephonyDutyUserId: true,
          telephonyDutySyncedAt: true,
          telephonyDutyUser: { select: { name: true, phone: true } },
        },
      });
      if (org === null) {
        return {
          seatAgentId: null,
          seatEmail: null,
          dutyUserId: null,
          dutyUserName: null,
          dutyUserPhone: null,
          syncedAt: null,
          sharedSeatInUse: false,
          perAgentCount: 0,
        };
      }

      const [perAgentCount, unprovisioned] = await Promise.all([
        tx.user.count({
          where: { deletedAt: null, frejunAgentId: { not: null } },
        }),
        tx.user.count({ where: { deletedAt: null, NOT: { frejunAgentId: { not: null } } } }),
      ]);

      return {
        seatAgentId: org.telephonySeatAgentId,
        seatEmail: org.telephonySeatEmail,
        dutyUserId: org.telephonyDutyUserId,
        dutyUserName: org.telephonyDutyUser?.name ?? null,
        dutyUserPhone: org.telephonyDutyUser?.phone ?? null,
        syncedAt: org.telephonyDutySyncedAt?.toISOString() ?? null,
        // A rota only routes something while somebody actually depends on it.
        sharedSeatInUse:
          org.telephonySeatAgentId !== null && org.telephonySeatAgentId !== '' && unprovisioned > 0,
        perAgentCount,
      };
    });
  }

  /**
   * Hand the shared seat to `userId`: their mobile becomes the number FreJun
   * rings for calls placed through it.
   *
   * Refusals, each with its own sentence because each needs a different person
   * to act: no seat configured (an admin config task), no permission, a
   * non-dialable phone (a data fix), a call in progress (wait), and the vendor
   * saying no (read what it said).
   */
  async setDuty(actor: JwtPayload, userId: string): Promise<TelephonyDutyState> {
    if (actor.role !== 'ADMIN' && actor.role !== 'OWNER') {
      throw new ForbiddenException(
        'Only an organization admin or owner can change who is on duty. Ask an admin to make this change.',
      );
    }
    if (this.provider.updateSeat === undefined) {
      throw new ServiceUnavailableException({
        code: 'TELEPHONY_SEAT_UNSUPPORTED',
        message: 'This telephony provider has no shared seat to move.',
      });
    }

    const target = await withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      const org = await tx.organization.findUnique({
        where: { id: actor.organizationId },
        select: {
          telephonySeatAgentId: true,
          telephonySeatEmail: true,
          telephonyDutyUserId: true,
          telephonyDutySyncedAt: true,
          telephonyDutyUser: { select: { name: true, phone: true } },
        },
      });
      if (org === null)
        throw new ConflictException({ code: 'ORG_NOT_FOUND', message: 'Organization not found' });
      if (
        org.telephonySeatAgentId === null ||
        org.telephonySeatAgentId === '' ||
        org.telephonySeatEmail === null ||
        org.telephonySeatEmail === ''
      ) {
        throw new ConflictException({
          code: 'TELEPHONY_SEAT_NOT_CONFIGURED',
          message:
            'No shared FreJun seat is configured. Add the seat agent id and account email in Settings first.',
        });
      }

      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { name: true, phone: true, deletedAt: true, frejunAgentId: true },
      });
      if (user === null || user.deletedAt !== null) {
        throw new ConflictException({
          code: 'DUTY_USER_NOT_FOUND',
          message: 'That person is not an active member of this organisation.',
        });
      }
      if (user.frejunAgentId !== null && user.frejunAgentId !== '') {
        // Not an error, but worth saying: their own seat already takes the call,
        // so putting them on duty changes nothing for them.
        this.logger.log(
          `Duty set to a user with a personal agent id (${user.frejunAgentId}); their own seat still wins`,
        );
      }
      if (user.phone === null || user.phone.trim() === '') {
        throw new ConflictException({
          code: 'DUTY_USER_HAS_NO_PHONE',
          message: `${user.name} has no mobile number saved. Add it in Users, then set the rota again.`,
        });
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

      let number: string;
      try {
        number = toFrejunE164(user.phone);
      } catch {
        throw new ConflictException({
          code: 'DUTY_USER_PHONE_NOT_DIALABLE',
          message: `${user.name}'s saved number is not dialable. Use +91 and ten digits.`,
        });
      }

      return {
        name: user.name,
        number,
        seatEmail: org.telephonySeatEmail,
        seatAgentId: org.telephonySeatAgentId,
        previousDutyUserId: org.telephonyDutyUserId,
      };
    });

    // Vendor first, row second: see the header. The rota is the vendor's state,
    // and ours is a cache of it.
    try {
      await this.provider.updateSeat({
        email: target.seatEmail,
        number: target.number,
        // T-FREJUN-ROTA (2026-12-12, proven live): FreJun refuses EVERY placement
        // on an INR plan when browser calling is off, with "Browser calling
        // license is required for INR subscription plan and browser calling must
        // be enabled". Clearing this flag therefore does not move the leg, it
        // stops dialling. Keep it on until the vendor offers a mobile agent leg.
        browserCalls: true,
      });
    } catch (error) {
      if (error instanceof TelephonyError) {
        this.logger.warn(`Seat update refused (${error.code}): ${error.message}`);
        throw new ConflictException({
          code: `TELEPHONY_SEAT_${error.code}`,
          // The vendor's sentence is the only thing that explains a refusal, so
          // it travels to the admin unchanged (same rule as the delete dialogs).
          message: error.providerMessage ?? error.message,
        });
      }
      throw error;
    }

    return withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      const updated = await tx.organization.update({
        where: { id: actor.organizationId },
        data: { telephonyDutyUserId: userId, telephonyDutySyncedAt: new Date() },
        select: {
          telephonyDutyUserId: true,
          telephonyDutySyncedAt: true,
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
          before: { telephonyDutyUserId: target.previousDutyUserId },
          after: { telephonyDutyUserId: userId, ringNumber: target.number },
          reason: `Shared FreJun seat now rings ${target.name} (${actor.email})`,
        },
      });
      const unprovisioned = await tx.user.count({
        where: { deletedAt: null, NOT: { frejunAgentId: { not: null } } },
      });
      const perAgentCount = await tx.user.count({
        where: { deletedAt: null, frejunAgentId: { not: null } },
      });
      return {
        seatAgentId: updated.telephonySeatAgentId,
        seatEmail: updated.telephonySeatEmail,
        dutyUserId: updated.telephonyDutyUserId,
        dutyUserName: updated.telephonyDutyUser?.name ?? null,
        dutyUserPhone: updated.telephonyDutyUser?.phone ?? null,
        syncedAt: updated.telephonyDutySyncedAt?.toISOString() ?? null,
        sharedSeatInUse:
          updated.telephonySeatAgentId !== null &&
          updated.telephonySeatAgentId !== '' &&
          unprovisioned > 0,
        perAgentCount,
      };
    });
  }
}
