// Session sweep - deletes auth session rows that are already past `expiresAt`
// (2026-11-29).
//
// WHY: better-auth has no sweeper. Every sign-in leaves a row in `Session` and
// nothing ever removes it, so the table keeps the token, the IP and the full
// user agent of every device that ever signed in, forever. Production held 32
// rows for a single OWNER account after two months, 19 of them long expired and
// 5 of them mine from one afternoon of curl probes.
//
// EXPIRED IS NOT USABLE: `session.findFirst` in apps/web (the BFF and
// lib/server/tenant) and better-auth itself both compare `expiresAt`, so a row
// past its deadline grants nothing. Removing it therefore cannot sign anyone
// out; it only stops the table from being a growing record of who used what
// device from which address.
//
// BOUNDARY: the predicate is `expiresAt < now`, never `<=`, and the clock is
// taken once per tick. A session that expires at exactly the tick instant
// survives this run and is removed by the next one, which is the safe direction
// for a job that touches authentication state.
//
// MULTI-REPLICA: no lock. Two replicas racing produce the same result because
// the delete is idempotent and the predicate is fixed at call time; the second
// one reports 0 deleted. The in-process flag below stops one instance from
// overlapping itself, which is the failure that would waste a connection, not
// the one that loses data.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { PrismaService } from '../prisma/prisma.module';

/** 03:30 server time, daily. Quiet hour; the sweep is cheap either way. */
export const SESSION_SWEEP_CRON = '0 30 3 * * *';

export type SessionSweepResult = {
  deleted: number;
  /** True when the previous tick had not finished and this one stood down. */
  skipped: boolean;
};

@Injectable()
export class SessionSweepService {
  private readonly logger = new Logger(SessionSweepService.name);
  private running = false;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Cron(SESSION_SWEEP_CRON)
  async tick(): Promise<void> {
    const { deleted, skipped } = await this.sweep();
    if (skipped) {
      this.logger.warn('session sweep skipped: the previous tick is still running');
      return;
    }
    if (deleted > 0) {
      this.logger.log(`session sweep removed ${deleted} expired session row(s)`);
    }
  }

  /**
   * Removes every session row whose expiry is strictly before `now`.
   *
   * `now` is a parameter so the test can pin the clock; production never passes
   * it. Returns the row count so the caller can log a real number instead of
   * claiming a cleanup happened.
   */
  async sweep(now: Date = new Date()): Promise<SessionSweepResult> {
    if (this.running) {
      return { deleted: 0, skipped: true };
    }
    this.running = true;
    try {
      const { count } = await this.prisma.$client.session.deleteMany({
        where: { expiresAt: { lt: now } },
      });
      return { deleted: count, skipped: false };
    } finally {
      this.running = false;
    }
  }
}
