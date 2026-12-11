// Applies a parsed provider event to the Call row.
//
// Runs as CRON_SERVICE inside the owning organisation's context, exactly like
// the WhatsApp ingest path: the sender is FreJun, not a staff user, and RLS
// still demands an org so a delivery can never touch another tenant.
//
// IDEMPOTENCY lives one level up (the WebhookEvent externalId upsert in the
// controller), so this file assumes each event arrives once and only decides
// what an event means. Unknown statuses are ignored, never thrown: a 500 makes
// FreJun retry a payload we will never accept, and the retry storm reads like
// an outage.
//
// INBOUND (2026-12-11): an inbound call has no row until its first event, so
// the first delivery creates one. The row is attached to the lead whose phone
// matches the caller and owned by that lead's owner, which is what makes
// "a customer calls back and it belongs to their telecaller" true in the data
// before any notification is sent. A caller who matches no lead is logged and
// dropped: Call.leadId is required, and inventing a lead from a phone number is
// a product decision, not something a webhook should do silently.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { withRlsContext } from '@shadhil/database';

import { cronContextFor } from '../common/cron-orgs';
import { PrismaService } from '../prisma/prisma.module';
import { isUniqueViolation } from './calls.service';
import type { ParsedCallEvent } from './telephony.provider';

/** What the caller (the webhook route) needs to notify the right person. */
export interface AppliedCallEvent {
  callId: string;
  leadId: string;
  /** The agent on the call, when the provider named one we know. */
  userId: string | null;
  /** The lead's owner. Who to tell when nobody picked up. */
  assigneeId: string;
  status: string;
  direction: 'INBOUND' | 'OUTBOUND';
  /**
   * True only on the transition INTO missed. A provider that re-sends the same
   * terminal status must not re-alert the telecaller, and the WebhookEvent
   * dedupe upstream keys on status, so this is the second line of defence.
   */
  becameMissed: boolean;
}

const TERMINAL = new Set(['COMPLETED', 'MISSED', 'FAILED', 'BUSY']);

/**
 * A dialled number in the form Lead.phoneE164 stores: digits only, country
 * code, no plus. FreJun sends the caller as `+91XXXXXXXXXX`, `91XXXXXXXXXX` or
 * a bare 10-digit mobile, so normalise all three before matching.
 */
export function toLeadPhoneE164(raw: string | null): string | null {
  if (raw === null) return null;
  const digits = raw.replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11) return digits;
  return null;
}

@Injectable()
export class CallEventsService {
  private readonly logger = new Logger(CallEventsService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async apply(organizationId: string, event: ParsedCallEvent): Promise<AppliedCallEvent | null> {
    if (event.providerCallId === null && event.transactionId === null) {
      this.logger.warn(`FreJun ${event.eventName} carried no call id or transaction_id; ignoring`);
      return null;
    }

    return withRlsContext(this.prisma.$client, cronContextFor(organizationId), async (tx) => {
      // Correlate on the provider id first, then on ours (placement passes our
      // Call id as transaction_id).
      const lookup =
        event.providerCallId !== null
          ? { providerCallId: event.providerCallId }
          : { id: event.transactionId as string };

      const existing = await tx.call.findFirst({
        where: { ...lookup, organizationId },
        select: {
          id: true,
          leadId: true,
          userId: true,
          status: true,
          recordingStatus: true,
          direction: true,
        },
      });

      if (existing === null) {
        return this.createInbound(tx, organizationId, event);
      }

      const status = event.status ?? existing.status;
      const isRecordingEvent = event.eventName === 'call.recording';
      // A recording event means the archive job has something to fetch. Do NOT
      // mark PENDING on a terminal status alone: a call that was never recorded
      // would leave a row retrying five times and then parking as FAILED.
      const recordingStatus =
        isRecordingEvent && existing.recordingStatus === 'NONE'
          ? 'PENDING'
          : existing.recordingStatus;

      const updated = await tx.call.update({
        where: { id: existing.id },
        data: {
          status,
          answeredAt: event.answeredAt ?? undefined,
          endedAt: event.endedAt ?? undefined,
          durationSec: event.durationSec ?? undefined,
          recordingStatus,
          ...(TERMINAL.has(status) && event.endedAt !== null && event.durationSec === null
            ? { durationSec: 0 }
            : {}),
        },
        select: { id: true, leadId: true, userId: true, status: true, direction: true },
      });

      const owner = await tx.lead.findFirst({
        where: { id: updated.leadId, organizationId },
        select: { ownerId: true },
      });

      return {
        callId: updated.id,
        leadId: updated.leadId,
        userId: updated.userId,
        assigneeId: owner?.ownerId ?? updated.userId ?? '',
        status: updated.status,
        direction: updated.direction,
        becameMissed: updated.status === 'MISSED' && existing.status !== 'MISSED',
      };
    });
  }

  /**
   * First event for a call we have never seen. Only inbound makes sense here:
   * an outbound call without a local row means placement failed before the row
   * was written, and inventing one would hide that.
   */
  private async createInbound(
    tx: Parameters<Parameters<typeof withRlsContext>[2]>[0],
    organizationId: string,
    event: ParsedCallEvent,
  ): Promise<AppliedCallEvent | null> {
    if (event.direction !== 'INBOUND') {
      this.logger.log(
        `FreJun ${event.eventName} for unknown call ${event.providerCallId ?? event.transactionId}; stored only`,
      );
      return null;
    }

    const phoneE164 = toLeadPhoneE164(event.fromNumber);
    if (phoneE164 === null) {
      this.logger.warn(`FreJun inbound call with no usable caller number; stored only`);
      return null;
    }

    const lead = await tx.lead.findFirst({
      where: { organizationId, phoneE164 },
      select: { id: true, ownerId: true },
    });
    if (lead === null) {
      this.logger.log(`FreJun inbound call from ${phoneE164} matches no lead; stored only`);
      return null;
    }

    const status = event.status ?? 'RINGING';
    try {
      const created = await tx.call.create({
        data: {
          organizationId,
          leadId: lead.id,
          userId: lead.ownerId,
          direction: 'INBOUND',
          status,
          providerCallId: event.providerCallId,
          fromNumber: event.fromNumber ?? '',
          toNumber: event.virtualNumber ?? '',
          startedAt: event.startedAt ?? new Date(),
          answeredAt: event.answeredAt ?? undefined,
          endedAt: event.endedAt ?? undefined,
          durationSec: event.durationSec ?? undefined,
        },
        select: { id: true, status: true },
      });

      return {
        callId: created.id,
        leadId: lead.id,
        userId: lead.ownerId,
        assigneeId: lead.ownerId,
        status: created.status,
        direction: 'INBOUND',
        becameMissed: created.status === 'MISSED',
      };
    } catch (error) {
      // The partial unique indexes allow one active call per lead and per
      // agent. A second inbound call while one is live is a real situation, not
      // a failure to page anyone about, so it is logged and dropped.
      if (isUniqueViolation(error)) {
        this.logger.warn(`FreJun inbound call skipped: lead ${lead.id} already has a live call`);
        return null;
      }
      throw error;
    }
  }
}
