// The softphone's credential lifecycle: consent, session, disconnect.
//
// WHAT THE BROWSER GETS AND WHAT IT NEVER GETS
//   - session() returns a SHORT-LIVED access token for the iframe to authorize
//     with, plus the FreJun account email the widget asks for. That is all.
//   - The refresh token never leaves this service. It is ciphertext in Postgres
//     and plaintext only inside this process, for the length of one HTTP call.
//
// WHY A REFRESH HAPPENS HERE AND NOT IN THE BROWSER: the access token expires
// while a telecaller is mid-shift. The dock asks for a session on load; if the
// token is near expiry this service refreshes first, so the iframe never
// authorizes with something about to die.
//
// WHEN REFRESH FAILS the answer is NEEDS_RECONNECT, not a retry loop: a revoked
// or expired grant cannot be repaired from our side, and a silent retry leaves
// someone talking into a call that never connected.
import { Inject, Injectable } from '@nestjs/common';
import type { JwtPayload } from '@shadhil/auth';
import type { SoftphoneSessionState } from '@shadhil/api-types';
import { rlsContextFrom, withRlsContext } from '@shadhil/database';

import { PrismaService } from '../prisma/prisma.module';
import {
  FREJUN_OAUTH,
  FreJunOAuthError,
  type FreJunOAuthPort,
  type OAuthTokens,
} from './frejun-oauth.client';
import { TokenCryptoError, decryptToken, encryptToken, tokenCryptoReady } from './token-crypto';

/** Refresh this long before the token actually expires. */
const REFRESH_SKEW_MS = 60_000;

export type SoftphoneSession = {
  accessToken: string;
  frejunEmail: string;
  /** ISO. The browser does not need it today; the dock may show a countdown. */
  expiresAt: string;
  /** The org's single virtual number, which the widget dials out from. */
  virtualNumber: string;
};

export class NeedsReconnectError extends Error {
  readonly code = 'FREJUN_RECONNECT_REQUIRED';
  constructor(message = 'Reconnect FreJun to restore the softphone') {
    super(message);
    this.name = 'NeedsReconnectError';
  }
}

@Injectable()
export class FreJunCredentialsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FREJUN_OAUTH) private readonly oauth: FreJunOAuthPort,
  ) {}

  /**
   * The state a page needs on load, without any of it being an error.
   *
   * NOT_CONFIGURED means the server has no FREJUN_TOKEN_KEY (an operator job,
   * not the telecaller's); RECONNECT_REQUIRED means this user's grant is gone or
   * unreadable. Both are ordinary answers here, because the dock asks on every
   * page and a 4xx per page view would be a console error per page view.
   */
  async sessionState(actor: JwtPayload): Promise<SoftphoneSessionState> {
    // CALLING OFF BY AN ADMIN COMES FIRST (owner, 2026-12-14: "don't open
    // softphone-dock section when telephony calls off by admin, only show the
    // toast message"). Before this, a switched-off office looked like "connect
    // FreJun", so the dock offered a Connect button that could not help: the
    // org-level switch would still refuse the call. The browser needs to know
    // the difference between "you have not connected" and "nobody can call".
    const calling = await this.callingEnabled(actor);
    if (!calling) {
      return {
        connected: false,
        reason: 'CALLS_DISABLED',
        message: 'Calling is switched off for this office. An admin turns it on in Settings.',
      };
    }
    if (!tokenCryptoReady()) {
      return {
        connected: false,
        reason: 'NOT_CONFIGURED',
        message: 'Telephony is not configured on this server',
      };
    }
    try {
      const session = await this.session(actor);
      return { connected: true, ...session };
    } catch (error) {
      if (error instanceof NeedsReconnectError) {
        return { connected: false, reason: 'RECONNECT_REQUIRED', message: error.message };
      }
      throw error;
    }
  }

  /**
   * The org's own switch, read under RLS like every other business query.
   *
   * A read failure is reported as "calling is on": this is the softphone's
   * cosmetic gate, and turning a transient database error into "an admin
   * switched calling off" would send people to the wrong screen. The placement
   * service enforces the switch for real.
   */
  private async callingEnabled(actor: JwtPayload): Promise<boolean> {
    try {
      return await withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
        const org = await tx.organization.findUnique({
          where: { id: actor.organizationId },
          select: { telephonyEnabled: true },
        });
        // Only an explicit false means switched off. A row that somehow lacks the
        // column (`undefined`) must not be read as "nobody may call": that would
        // take the dialler away from the whole office on a plumbing mistake.
        return org === null ? true : org.telephonyEnabled !== false;
      });
    } catch {
      return true;
    }
  }

  /**
   * Store the grant a telecaller just consented to. The FreJun email comes from
   * the consent redirect (`?code=…&email=…`), not from our own user row: it is
   * the vendor account that authorised, and they can differ.
   */
  async connect(
    actor: JwtPayload,
    code: string,
    frejunEmail: string,
  ): Promise<{ frejunEmail: string; expiresAt: string }> {
    const tokens = await this.exchange(code);
    const expiresAt = this.expiryFrom(tokens);

    // Encrypt BEFORE the transaction: if the key is missing this throws and no
    // row is ever written. A plaintext fallback is the one outcome this service
    // must never have.
    const accessTokenEnc = encryptToken(tokens.accessToken);
    const refreshTokenEnc = encryptToken(tokens.refreshToken);

    await withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      await tx.freJunCredential.upsert({
        where: {
          organizationId_userId: { organizationId: actor.organizationId, userId: actor.sub },
        },
        create: {
          organizationId: actor.organizationId,
          userId: actor.sub,
          frejunEmail,
          accessTokenEnc,
          refreshTokenEnc,
          accessExpiresAt: expiresAt,
        },
        update: { frejunEmail, accessTokenEnc, refreshTokenEnc, accessExpiresAt: expiresAt },
      });
    });

    return { frejunEmail, expiresAt: expiresAt.toISOString() };
  }

  /**
   * A usable access token for this user, refreshed if it is about to expire.
   * Throws NeedsReconnectError when there is no grant or it cannot be renewed.
   */
  async session(actor: JwtPayload): Promise<SoftphoneSession> {
    const row = await withRlsContext(this.prisma.$client, rlsContextFrom(actor), (tx) =>
      tx.freJunCredential.findUnique({
        where: {
          organizationId_userId: { organizationId: actor.organizationId, userId: actor.sub },
        },
      }),
    );
    if (row === null) throw new NeedsReconnectError('FreJun is not connected for this account');

    const virtualNumber = await this.virtualNumber(actor);

    const now = Date.now();
    if (row.accessExpiresAt.getTime() - REFRESH_SKEW_MS > now) {
      return {
        accessToken: this.decrypt(row.accessTokenEnc),
        frejunEmail: row.frejunEmail,
        expiresAt: row.accessExpiresAt.toISOString(),
        virtualNumber,
      };
    }

    const refreshToken = this.decrypt(row.refreshTokenEnc);
    let tokens: OAuthTokens;
    try {
      tokens = await this.oauth.refresh(refreshToken);
    } catch (error) {
      if (error instanceof FreJunOAuthError) throw new NeedsReconnectError();
      throw error;
    }

    const expiresAt = this.expiryFrom(tokens);
    const accessTokenEnc = encryptToken(tokens.accessToken);
    const refreshTokenEnc = encryptToken(tokens.refreshToken);

    await withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      await tx.freJunCredential.update({
        where: {
          organizationId_userId: { organizationId: actor.organizationId, userId: actor.sub },
        },
        data: { accessTokenEnc, refreshTokenEnc, accessExpiresAt: expiresAt },
      });
    });

    return {
      accessToken: tokens.accessToken,
      frejunEmail: row.frejunEmail,
      expiresAt: expiresAt.toISOString(),
      virtualNumber,
    };
  }

  /**
   * The DID the call must appear to come from. Read here rather than accepted
   * from the browser: "one number from the CRM" is the client's rule, and a
   * client-supplied number would let a telecaller dial from someone else's.
   */
  private async virtualNumber(actor: JwtPayload): Promise<string> {
    const org = await withRlsContext(this.prisma.$client, rlsContextFrom(actor), (tx) =>
      tx.organization.findUnique({
        where: { id: actor.organizationId },
        select: { telephonyDid: true },
      }),
    );
    if (org?.telephonyDid == null || org.telephonyDid === '') {
      throw new NeedsReconnectError('This office has no telephony number configured');
    }
    return org.telephonyDid;
  }

  /** Forget the grant. The row goes, rather than being blanked: a zeroed token
   *  is indistinguishable from a revoked one. */
  async disconnect(actor: JwtPayload): Promise<void> {
    await withRlsContext(this.prisma.$client, rlsContextFrom(actor), async (tx) => {
      await tx.freJunCredential.deleteMany({
        where: { organizationId: actor.organizationId, userId: actor.sub },
      });
    });
  }

  private async exchange(code: string): Promise<OAuthTokens> {
    try {
      return await this.oauth.exchangeCode(code);
    } catch (error) {
      if (error instanceof FreJunOAuthError) {
        // A rejected code is a consent problem, not a session problem.
        throw new NeedsReconnectError(`FreJun rejected the consent code: ${error.message}`);
      }
      throw error;
    }
  }

  private expiryFrom(tokens: OAuthTokens): Date {
    return new Date(Date.now() + tokens.expiresInSec * 1000);
  }

  private decrypt(sealed: string): string {
    try {
      return decryptToken(sealed);
    } catch (error) {
      // Wrong key or an altered row: unusable either way, and the honest answer
      // is a reconnect rather than a 500 the telecaller cannot act on.
      if (error instanceof TokenCryptoError) throw new NeedsReconnectError();
      throw error;
    }
  }
}
