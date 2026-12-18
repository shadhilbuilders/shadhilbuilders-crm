// Follow-up reminders - the cron that tells the lead owner and the team manager
// that a promised call-back is due (owner, 2026-12-18: "make sure in-app and
// web-push notification send to both team manager and lead owner on the follow up
// date").
//
// WHEN: the tick that first sees `Lead.followUpAt <= now`. Not "the start of the
// day": the customer said "call me after 6", so the reminder is due at 6, and a
// morning digest for an evening appointment is a reminder to do something you
// cannot do yet.
//
// WHO: the lead owner (`Lead.ownerId`) and the manager of the lead's team
// (`Team.managerId`). No org owners, no assignee - that is the visit audience, a
// different question. Both are de-duplicated and both must be live accounts: never
// page a de-activated manager.
//
// ONCE: `Lead.followUpNotifiedAt` is CLAIMED with a conditional update before any
// send. Two replicas racing, or a lost Redis lock, cannot page a manager twice for
// one appointment. The claim is released if nobody could be told, so the next tick
// retries; it stays once at least one person was reached, because a duplicate push
// for an appointment the recipient has already acted on is worse than a partial
// delivery (the dashboard lists the row either way).
//
// A rewritten appointment clears the stamp (the transition nulls it whenever it
// writes a new `followUpAt`), so a customer who postpones to tomorrow gets a
// reminder for tomorrow and not a second one for today.
//
// Safety shell mirrors visit-reminders and overdue-alerts: Redis lock + lease
// renewal, per-org CRON_SERVICE contexts, in-process overlap guard, a per-org batch
// cap, and bounded emit concurrency.
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';

import { leadStateLabel } from '@shadhil/api-types';
import { withRlsContext, type PrismaClient } from '@shadhil/database';

import { forEachOrganization } from '../common/cron-orgs';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.module';
import { RedisService } from '../redis/redis.module';

export const FOLLOW_UP_REMINDER_LOCK_KEY = 'cron:follow-up-reminders:lock';
const LOCK_TTL_SEC = 50;
const LOCK_RENEWAL_SEC = 25;
const PER_ORG_BATCH = 100;
const EMIT_CONCURRENCY = 10;

/**
 * A reminder that is more than a day late is not a reminder any more: the
 * appointment has passed and the lead is sitting in someone's queue being seen on
 * the dashboard. Sending it would page two people about yesterday's 6pm.
 */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

type DueFollowUp = {
  id: string;
  name: string;
  phone: string;
  state: string;
  organizationId: string;
  projectId: string;
  ownerId: string;
  teamId: string | null;
  followUpAt: Date;
};

/**
 * One promised call, formatted for a notification body: "19 Dec at 6:00 pm".
 *
 * IST because the reader is in Chennai and the appointment was made in their own
 * words ("call me after 6"). The date is always shown, even for today: a push can
 * arrive at 23:58 for a 00:10 appointment, and a bare time would then be wrong by a
 * day.
 */
export function formatFollowUpWhen(at: Date): string {
  const day = at.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  });
  const time = at.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
  // "19 Dec at 06:00 pm" - assembled from two calls so the separator is ours rather
  // than a locale comma, which reads as a list.
  return `${day} at ${time}`;
}

@Injectable()
export class FollowUpRemindersService implements OnModuleDestroy {
  private readonly logger = new Logger(FollowUpRemindersService.name);
  private readonly replicaId = randomUUID();
  private cronRunning = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  private get client(): PrismaClient {
    return this.prismaService.$client;
  }

  onModuleDestroy(): void {
    if (this.renewTimer !== null) clearInterval(this.renewTimer);
  }

  @Cron('* * * * *')
  async processDue(): Promise<void> {
    if (this.cronRunning) {
      this.logger.warn('Previous follow-up reminder tick still running - skipping');
      return;
    }
    this.cronRunning = true;
    try {
      await this.tick();
    } catch (err) {
      // Never let a tick failure escape the @Cron handler: an unhandled rejection
      // there stops the scheduler for every later minute.
      this.logger.error(
        `Follow-up reminder tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.cronRunning = false;
    }
  }

  /** Returns the number of reminders sent. Tests drive this directly. */
  async tick(now: Date = new Date()): Promise<number> {
    const acquired = await this.redis.acquireLock(
      FOLLOW_UP_REMINDER_LOCK_KEY,
      LOCK_TTL_SEC,
      this.replicaId,
    );
    if (!acquired) return 0;

    this.renewTimer = setInterval(() => {
      void this.redis
        .renewLease(FOLLOW_UP_REMINDER_LOCK_KEY, this.replicaId, LOCK_TTL_SEC)
        .catch((err: unknown) =>
          this.logger.error(
            `Lease renewal error: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }, LOCK_RENEWAL_SEC * 1000);

    let sent = 0;
    try {
      await forEachOrganization(this.client, this.logger, 'Follow-up reminders', async (ctx) => {
        const due = await withRlsContext(this.client, ctx, async (tx) => {
          const db = tx as unknown as PrismaClient;
          return (await db.lead.findMany({
            where: {
              followUpAt: { not: null, lte: now },
              // The claim column: only rows nobody has reminded yet.
              followUpNotifiedAt: null,
            },
            orderBy: { followUpAt: 'asc' },
            take: PER_ORG_BATCH,
            select: {
              id: true,
              name: true,
              phone: true,
              state: true,
              organizationId: true,
              projectId: true,
              ownerId: true,
              teamId: true,
              followUpAt: true,
            },
          })) as DueFollowUp[];
        });

        for (const lead of due) {
          try {
            if (await this.remind(ctx, lead, now)) sent += 1;
          } catch (err) {
            this.logger.error(
              `Follow-up reminder failed for lead ${lead.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      });
    } finally {
      if (this.renewTimer !== null) clearInterval(this.renewTimer);
      this.renewTimer = null;
      await this.redis.releaseLock(FOLLOW_UP_REMINDER_LOCK_KEY, this.replicaId);
    }
    return sent;
  }

  /**
   * The audience: the lead owner and the manager of the lead's team.
   *
   * Read as CRON_SERVICE so the audience is a property of the lead, not of who
   * triggered the tick. De-duplicated (a manager can own the lead too) and filtered
   * to live accounts.
   */
  private async audience(
    ctx: { userId: string; role: 'CRON_SERVICE'; organizationId: string },
    lead: DueFollowUp,
  ): Promise<string[]> {
    return withRlsContext(this.client, ctx, async (tx) => {
      const db = tx as unknown as PrismaClient;
      const ids = new Set<string>([lead.ownerId]);
      if (lead.teamId !== null) {
        const team = await db.team.findFirst({
          where: { id: lead.teamId, organizationId: lead.organizationId, deletedAt: null },
          select: { managerId: true },
        });
        if (team?.managerId) ids.add(team.managerId);
      }
      const live = await db.user.findMany({
        where: { id: { in: [...ids] }, organizationId: lead.organizationId, deletedAt: null },
        select: { id: true },
      });
      return live.map((u) => u.id);
    });
  }

  /** Claim, notify, and release the claim only if nobody could be told. */
  private async remind(
    ctx: { userId: string; role: 'CRON_SERVICE'; organizationId: string },
    lead: DueFollowUp,
    now: Date,
  ): Promise<boolean> {
    // Claim first. `followUpAt: { lte: now }` is part of the guard so a lead whose
    // appointment was just pushed to next week cannot be claimed and paged by a
    // tick that read the old value a moment earlier.
    const claimed = await withRlsContext(this.client, ctx, async (tx) =>
      (tx as unknown as PrismaClient).lead.updateMany({
        where: { id: lead.id, followUpNotifiedAt: null, followUpAt: { lte: now } },
        data: { followUpNotifiedAt: now },
      }),
    );
    if (claimed.count !== 1) return false;

    // Too late to be useful: claim and stay silent, so the row leaves every future
    // scan instead of being retried forever.
    if (now.getTime() - lead.followUpAt.getTime() > STALE_AFTER_MS) {
      this.logger.warn(
        `Follow-up reminder for lead ${lead.id} dropped: due ${lead.followUpAt.toISOString()}, more than a day late`,
      );
      return false;
    }

    const recipients = await this.audience(ctx, lead);
    if (recipients.length === 0) {
      // Nobody live to tell. Release so a re-activated owner still gets it.
      await withRlsContext(this.client, ctx, async (tx) =>
        (tx as unknown as PrismaClient).lead.updateMany({
          where: { id: lead.id },
          data: { followUpNotifiedAt: null },
        }),
      );
      this.logger.warn(`Follow-up reminder for lead ${lead.id} has no live recipient`);
      return false;
    }

    // `emit` writes the in-app row, the audit entry and fires the web push
    // (NotificationsService.pushBestEffort), so one call is both channels.
    // Friendly state label, never the raw enum: the reader is a person, and the
    // 2026-12-18 rule is that a rep sees "Call back", not CALL_BACK.
    const payload = {
      type: 'lead.follow_up.due',
      title: `Call back ${lead.name} on ${formatFollowUpWhen(lead.followUpAt)}`,
      body: `The customer asked to be called back on ${formatFollowUpWhen(
        lead.followUpAt,
      )}. The lead is still ${leadStateLabel(lead.state)}.`,
      leadId: lead.id,
      projectId: lead.projectId,
      organizationId: lead.organizationId,
    };

    let delivered = 0;
    for (let i = 0; i < recipients.length; i += EMIT_CONCURRENCY) {
      const results = await Promise.allSettled(
        recipients
          .slice(i, i + EMIT_CONCURRENCY)
          .map((sub) => this.notifications.emit(sub, payload)),
      );
      for (const r of results) {
        if (r.status === 'fulfilled') delivered += 1;
        else this.logger.error(`Follow-up emit failed for lead ${lead.id}: ${String(r.reason)}`);
      }
    }

    // The claim stays even on a partial delivery: the row is due now, the dashboard
    // shows it, and paging anybody twice for one appointment is the worse failure.
    if (delivered < recipients.length) {
      this.logger.warn(
        `Follow-up reminder for lead ${lead.id} reached ${delivered} of ${recipients.length} recipients`,
      );
    }
    return delivered > 0;
  }
}
