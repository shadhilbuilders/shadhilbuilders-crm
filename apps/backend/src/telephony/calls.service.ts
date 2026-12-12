// Calls service - placement, the busy locks, and the read model the timeline
// uses. FreJun is the carrier; this file owns the rules.
//
// WHY THE ROW IS INSERTED BEFORE THE PROVIDER CALL: the two partial unique
// indexes (one active Call per lead, one per agent) are the only thing that
// holds when two clicks land 50ms apart. Inserting a pending row first takes
// that lock, so the second click loses at the database instead of dialling the
// customer twice. If placement then fails, the row is updated to FAILED rather
// than deleted: a failed attempt is history the telecaller should see.
//
// WHAT THIS FILE DOES NOT DO: parse provider payloads (the provider does), or
// decide when a call ended (the webhook does). Both keep the wire format and
// the state machine out of the request path.

import { randomUUID } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { CallDto } from '@shadhil/api-types';
import { seatBusyMessage } from '@shadhil/api-types';

import { bffMediaPath } from '../storage/media-display';
import type { JwtPayload } from '@shadhil/auth';
import { rlsContextFrom, withRlsContext } from '@shadhil/database';

import { PrismaService } from '../prisma/prisma.module';
import { FrejunSeatService } from './frejun-seat.service';
import { toFrejunE164 } from './frejun.provider';
import { TELEPHONY_PROVIDER, TelephonyError, type TelephonyProvider } from './telephony.provider';

/** Statuses that mean "this call still occupies the line". */
const ACTIVE_STATUSES = ['INITIATING', 'RINGING', 'ANSWERED'] as const;

export interface CallRowShape {
  id: string;
  leadId: string;
  userId: string | null;
  direction: 'OUTBOUND' | 'INBOUND';
  status: CallDto['status'];
  fromNumber: string;
  toNumber: string;
  startedAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  durationSec: number | null;
  recordingStatus: CallDto['recordingStatus'];
  recordingKey: string | null;
  failureReason: string | null;
}

/** One place that turns a row into the wire shape, so no caller invents it. */
export function toCallDto(row: CallRowShape): CallDto {
  return {
    id: row.id,
    leadId: row.leadId,
    userId: row.userId,
    direction: row.direction,
    status: row.status,
    fromNumber: row.fromNumber,
    toNumber: row.toNumber,
    startedAt: row.startedAt.toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    durationSec: row.durationSec,
    recordingStatus: row.recordingStatus,
    // The player may only be offered when our copy exists. A key without bytes
    // would 404 in the media route and look like a broken recording.
    recordingAvailable: row.recordingKey !== null && row.recordingStatus === 'READY',
    // A recording is private audio, never a public CDN image, so it always
    // takes the authenticated BFF path. Same policy module as chat attachments
    // and avatars: one derivation, so a list and a detail view cannot disagree.
    recordingUrl:
      row.recordingKey !== null && row.recordingStatus === 'READY'
        ? bffMediaPath(row.recordingKey)
        : null,
    failureReason: row.failureReason,
  };
}

/**
 * Postgres unique violation, whichever layer surfaces it. Prisma's engine
 * reports P2002; the driver adapter used in production reports 23505 on `code`,
 * and some paths only carry it inside the message. All three are the same
 * event: the row already exists.
 */
export function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'P2002' || code === '23505') return true;
  if (!(error instanceof Error)) return false;
  return error.message.includes('23505') || error.message.includes('duplicate key value violates');
}

@Injectable()
export class CallsService {
  private readonly logger = new Logger(CallsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TELEPHONY_PROVIDER) private readonly provider: TelephonyProvider,
    @Inject(FrejunSeatService) private readonly seats: FrejunSeatService,
  ) {}

  /**
   * Place one outbound call for the lead, from the org's single DID.
   *
   * Guards run in this order and each has its own conflict code, because the UI
   * shows the reason on the disabled button: a generic 409 would make every
   * failure look like "busy".
   */
  async start(actor: JwtPayload, leadId: string): Promise<CallDto> {
    const ctx = rlsContextFrom(actor);

    const lead = await withRlsContext(this.prisma.$client, ctx, (tx) =>
      tx.lead.findUnique({
        where: { id: leadId },
        select: {
          id: true,
          name: true,
          phoneE164: true,
          organizationId: true,
          ownerId: true,
          coOwnerId: true,
        },
      }),
    );
    if (lead === null) throw new NotFoundException('Lead not found');

    const mayCall =
      actor.role === 'ADMIN' ||
      actor.role === 'OWNER' ||
      lead.ownerId === actor.sub ||
      lead.coOwnerId === actor.sub;
    if (!mayCall) {
      throw new ForbiddenException({
        code: 'NOT_YOUR_LEAD',
        message: 'This lead belongs to someone else',
      });
    }

    if (lead.phoneE164.length === 0) {
      throw new ConflictException({
        code: 'LEAD_HAS_NO_PHONE',
        message: 'This lead has no phone number',
      });
    }

    const org = await withRlsContext(this.prisma.$client, ctx, (tx) =>
      tx.organization.findUnique({
        where: { id: lead.organizationId },
        select: { telephonyEnabled: true, telephonyDid: true },
      }),
    );
    if (org === null || !org.telephonyEnabled || org.telephonyDid === null) {
      throw new ConflictException({
        code: 'TELEPHONY_NOT_CONFIGURED',
        message: 'Telephony is not enabled for this organisation',
      });
    }

    // T-FREJUN-ROTA (2026-12-12): a personal agent id wins; otherwise the org's
    // shared seat takes the call and rings whoever is on duty. One resolver, so
    // the day everyone has a seat of their own there is nothing to change here.
    const resolved = await this.seats.resolveAgentId(actor);
    const agentId = resolved.agentId;
    if (agentId === null) {
      throw new ConflictException({
        code: 'AGENT_NOT_PROVISIONED',
        message: 'Your account has no telephony agent id yet',
      });
    }

    let destination: string;
    try {
      destination = toFrejunE164(lead.phoneE164);
    } catch {
      throw new ConflictException({
        code: 'LEAD_HAS_NO_PHONE',
        message: 'This lead phone is not dialable',
      });
    }

    const callId = randomUUID();
    const fromNumber = org.telephonyDid;

    // Insert first: this is where the lead/agent locks are taken.
    try {
      await withRlsContext(this.prisma.$client, ctx, async (tx) => {
        const busyLead = await tx.call.findFirst({
          where: { leadId, status: { in: [...ACTIVE_STATUSES] } },
          select: { id: true },
        });
        if (busyLead !== null) {
          throw new ConflictException({
            code: 'LEAD_BUSY',
            message: 'A call on this lead is already active',
          });
        }
        const busyAgent = await tx.call.findFirst({
          where: { userId: actor.sub, status: { in: [...ACTIVE_STATUSES] } },
          select: { id: true },
        });
        if (busyAgent !== null) {
          throw new ConflictException({ code: 'AGENT_BUSY', message: 'You are already on a call' });
        }
        // T-SEAT-LOCK (2026-12-12): the shared seat carries ONE simultaneous
        // call, and this check used to be both racy and blind. Racy: two clicks
        // 50ms apart both read before either insert. Blind: a TELECALLER cannot
        // see a colleague's Call row under call_select_team, so the guard never
        // fired for the people it protects. liveSeatInTx takes an org-scoped
        // transaction lock and asks the SECURITY DEFINER helper, which sees the
        // whole organization's line state without widening the row policy.
        if (resolved.shared) {
          const seat = await this.seats.liveSeatInTx(tx, lead.organizationId);
          if (seat.busy) {
            throw new ConflictException({
              code: 'TELEPHONY_SEAT_BUSY',
              // One builder for the button and the refusal, so the sentence a
              // person reads after the click is the same one they should have
              // read before it.
              message: seatBusyMessage(seat),
            });
          }
        }
        await tx.call.create({
          data: {
            id: callId,
            organizationId: lead.organizationId,
            leadId,
            userId: actor.sub,
            direction: 'OUTBOUND',
            status: 'INITIATING',
            provider: 'FREJUN',
            fromNumber,
            toNumber: destination,
          },
        });
      });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (isUniqueViolation(error)) {
        // Two clicks won the race past the checks; the index settled it.
        throw new ConflictException({
          code: 'LEAD_BUSY',
          message: 'A call on this lead is already active',
        });
      }
      throw error;
    }

    try {
      const placed = await this.provider.startCall({
        agentId,
        toE164: destination,
        fromDid: fromNumber,
        callId,
        candidateName: lead.name,
      });
      return await this.patchCall(actor, callId, { providerCallId: placed.providerCallId });
    } catch (error) {
      const message = error instanceof TelephonyError ? error.message : String(error);
      this.logger.warn(`Call ${callId} placement failed: ${message}`);
      await this.patchCall(actor, callId, {
        status: 'FAILED',
        failureReason: message.slice(0, 500),
      });
      throw this.toHttpError(error);
    }
  }

  /** Every call on a lead, newest first. The timeline merges this with Activity. */
  async listForLead(actor: JwtPayload, leadId: string): Promise<CallDto[]> {
    const rows = await withRlsContext(this.prisma.$client, rlsContextFrom(actor), (tx) =>
      tx.call.findMany({
        where: { leadId },
        orderBy: { startedAt: 'desc' },
        take: 100,
        select: {
          id: true,
          leadId: true,
          userId: true,
          direction: true,
          status: true,
          fromNumber: true,
          toNumber: true,
          startedAt: true,
          answeredAt: true,
          endedAt: true,
          durationSec: true,
          recordingStatus: true,
          recordingKey: true,
          failureReason: true,
        },
      }),
    );
    return rows.map((row) => toCallDto(row as CallRowShape));
  }

  private async patchCall(
    actor: JwtPayload,
    callId: string,
    data: { providerCallId?: string; status?: 'FAILED'; failureReason?: string },
  ): Promise<CallDto> {
    const row = await withRlsContext(this.prisma.$client, rlsContextFrom(actor), (tx) =>
      tx.call.update({
        where: { id: callId },
        data,
        select: {
          id: true,
          leadId: true,
          userId: true,
          direction: true,
          status: true,
          fromNumber: true,
          toNumber: true,
          startedAt: true,
          answeredAt: true,
          endedAt: true,
          durationSec: true,
          recordingStatus: true,
          recordingKey: true,
          failureReason: true,
        },
      }),
    );
    return toCallDto(row as CallRowShape);
  }

  /**
   * Provider failures become HTTP statuses the UI can act on. A 502 with the
   * provider's own sentence is far more useful to whoever is watching than a
   * generic 500, and it is what the review's "readable error" gap asked for.
   */
  private toHttpError(error: unknown): Error {
    if (!(error instanceof TelephonyError))
      return error instanceof Error ? error : new Error(String(error));
    const message = error.providerMessage ?? error.message;
    if (error.code === 'TIMEOUT' || error.code === 'PROVIDER_UNAVAILABLE') {
      return new ConflictException({
        code: error.code,
        message: `Telephony unavailable: ${message}`,
      });
    }
    if (error.code === 'NOT_CONFIGURED') {
      return new ConflictException({ code: 'TELEPHONY_NOT_CONFIGURED', message });
    }
    return new ConflictException({ code: error.code, message: `Call not placed: ${message}` });
  }
}
