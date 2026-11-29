// Auth table sweep - deletes `Session` and `Verification` rows that are already
// past `expiresAt` (2026-11-29).
//
// WHY: better-auth has no sweeper for either table. Every sign-in leaves a
// Session row and every reset or verification token leaves a Verification row,
// and nothing removes them, so both keep the token, the IP and the full user
// agent of every device that ever signed in, forever. Production held 32 Session
// rows for a single OWNER account after two months, 19 of them long expired,
// before this was written.
//
// EXPIRED IS NOT USABLE: `session.findFirst` in apps/web (the BFF and
// lib/server/tenant) and better-auth itself compare `expiresAt`, so a row past
// its deadline grants nothing. Removing it cannot sign anyone out or invalidate
// a token that still worked; it only stops the tables being a growing record of
// who used what device from which address.
//
// BOUNDARY: the predicate is `expiresAt < now`, never `<=`, and the clock is
// taken once per tick and reused for both deletes. A row expiring at exactly the
// tick instant survives this run and goes on the next one, which is the safe
// direction for a job that touches authentication state.
//
// MULTI-REPLICA: no lock. Two replicas racing produce the same result because the
// deletes are idempotent and the predicate is fixed at call time; the second
// reports 0. The in-process flag stops one instance overlapping itself, which is
// the failure that wastes connections, not the one that loses data.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { PrismaService } from '../prisma/prisma.module';

/** 03:30 server time, daily. Quiet hour; the sweep is cheap either way. */
export const AUTH_SWEEP_CRON = '0 30 3 * * *';

export type AuthSweepResult = {
  sessions: number;
  verifications: number;
  /** True when the previous tick had not finished and this one stood down. */
  skipped: boolean;
};

@Injectable()
export class AuthSweepService {
  private readonly logger = new Logger(AuthSweepService.name);
  private running = false;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Cron(AUTH_SWEEP_CRON)
  async tick(): Promise<void> {
    const result = await this.sweep();
    if (result.skipped) {
      this.logger.warn('auth sweep skipped: the previous tick is still running');
      return;
    }
    if (result.sessions > 0) {
      this.logger.log(`auth sweep removed ${result.sessions} expired session row(s)`);
    }
    if (result.verifications > 0) {
      this.logger.log(`auth sweep removed ${result.verifications} expired verification row(s)`);
    }
  }

  /**
   * Removes every Session and Verification row whose expiry is strictly before
   * `now`.
   *
   * `now` is a parameter so the test can pin the clock; production never passes
   * it. Counts are returned so the caller logs real numbers instead of claiming
   * a cleanup happened.
   */
  async sweep(now: Date = new Date()): Promise<AuthSweepResult> {
    if (this.running) {
      return { sessions: 0, verifications: 0, skipped: true };
    }
    this.running = true;
    try {
      const client = this.prisma.$client;
      const { count: sessions } = await client.session.deleteMany({
        where: { expiresAt: { lt: now } },
      });
      const { count: verifications } = await client.verification.deleteMany({
        where: { expiresAt: { lt: now } },
      });
      return { sessions, verifications, skipped: false };
    } finally {
      this.running = false;
    }
  }
}
