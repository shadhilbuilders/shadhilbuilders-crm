// The shared account's vendor directory lookup (2026-12-14).
//
// WHY THIS SERVICE EXISTS AT ALL: the owner went to FreJun's dashboard looking
// for the `user_id` the settings form calls "agent id" and could not find it,
// because the dashboard does not show it - it is only in the users API. Asking
// an admin to copy a value that no screen displays is a dead end, so the CRM
// resolves it: the admin types the account email they CAN see and this service
// asks the vendor for the id.
//
// WHY NOT IN FrejunSeatService: that service holds the rota and makes no vendor
// call at all (its test asserts the constructor has exactly one dependency, so
// nobody can quietly turn the rota into a vendor write again). This is a read
// against the vendor, so it gets its own home rather than weakening that
// invariant.
import { Inject, Injectable, Logger, ForbiddenException } from '@nestjs/common';
import type { JwtPayload } from '@shadhil/auth';
import type { TelephonySeatLookup } from '@shadhil/api-types';

import { TELEPHONY_PROVIDER, type SeatUser, type TelephonyProvider } from './telephony.provider';

/**
 * The vendor answers an unknown email with a 400 whose message is "No User
 * Found" (verified against the live account, 2026-12-14). Passing that through
 * leaves an admin staring at two words that do not name the field they typed, so
 * it is turned into a sentence that does.
 */
function noSuchEmail(email: string): string {
  return `FreJun has no account with the email ${email}. Use the address the seats are billed under, not a person's name.`;
}

function isNoSuchUser(message: string): boolean {
  return /no user|user not found|not found/i.test(message);
}

@Injectable()
export class FrejunSeatLookupService {
  private readonly logger = new Logger(FrejunSeatLookupService.name);

  constructor(@Inject(TELEPHONY_PROVIDER) private readonly provider: TelephonyProvider) {}

  /**
   * The vendor's `user_id` for an email.
   *
   * Admin-only, matching who may edit the shared seat at all: the id addresses
   * the office's one paid account, so handing it out to everyone is handing out
   * the account's calling identity.
   *
   * Every failure comes back as `found: false` with a sentence written for the
   * person who typed the email. A thrown 500 here would reach the admin as
   * "something went wrong" and leave them guessing whether the email or the API
   * key is wrong.
   */
  async lookup(actor: JwtPayload, email: string): Promise<TelephonySeatLookup> {
    if (actor.role !== 'ADMIN' && actor.role !== 'OWNER') {
      throw new ForbiddenException('Only an organization admin or owner can look up a seat.');
    }

    const trimmed = email.trim();
    if (trimmed.length === 0) {
      return { found: false, message: 'Type the FreJun account email first.' };
    }
    if (this.provider.findUserByEmail === undefined) {
      return { found: false, message: 'This telephony provider has no user directory.' };
    }

    let user: SeatUser | null;
    try {
      user = await this.provider.findUserByEmail(trimmed);
    } catch (error) {
      // The vendor's own words when it has them: "FreJun rejected the API key"
      // tells an operator something "not found" never would. "No User Found" is
      // the one message that is about the email, so it becomes a sentence.
      const message = error instanceof Error ? error.message : 'FreJun lookup failed';
      if (isNoSuchUser(message)) {
        return { found: false, message: noSuchEmail(trimmed) };
      }
      this.logger.warn(`Seat lookup for ${trimmed} failed: ${message}`);
      return { found: false, message };
    }

    if (user === null) {
      return { found: false, message: noSuchEmail(trimmed) };
    }

    return {
      found: true,
      userId: user.userId,
      name: user.name,
      email: user.email,
      phone: user.phone,
    };
  }
}
