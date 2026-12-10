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

import { Inject, Injectable, Logger } from '@nestjs/common';
import { withRlsContext } from '@shadhil/database';

import { cronContextFor } from '../common/cron-orgs';
import { PrismaService } from '../prisma/prisma.module';
import type { ParsedCallEvent } from './telephony.provider';

/** What the caller (the webhook route) needs to notify the right person. */
export interface AppliedCallEvent {
  callId: string;
  leadId: string;
  userId: string | null;
  status: string;
}

const TERMINAL = new Set(['COMPLETED', 'MISSED', 'FAILED', 'BUSY']);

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
      // Call id as transaction_id). A miss is not an error: an inbound call
      // from an unknown number has no row yet, and that is a product question,
      // not a webhook failure.
      const lookup =
        event.providerCallId !== null
          ? { providerCallId: event.providerCallId }
          : { id: event.transactionId as string };

      const existing = await tx.call.findFirst({
        where: { ...lookup, organizationId },
        select: { id: true, leadId: true, userId: true, status: true, recordingStatus: true },
      });
      if (existing === null) {
        this.logger.log(
          `FreJun ${event.eventName} for unknown call ${event.providerCallId ?? event.transactionId}; stored only`,
        );
        return null;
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
        select: { id: true, leadId: true, userId: true, status: true },
      });

      return {
        callId: updated.id,
        leadId: updated.leadId,
        userId: updated.userId,
        status: updated.status,
      };
    });
  }
}
