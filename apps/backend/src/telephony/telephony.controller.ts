// Telephony REST surface, scoped to the caller's RLS context and thin: the
// rules live in the services.
//
//   POST   /api/telephony/calls                   { leadId }      -> CallDto
//   GET    /api/telephony/leads/:leadId/calls                     -> CallDto[]
//   GET    /api/telephony/softphone-session                       -> SoftphoneSession
//   POST   /api/telephony/frejun/connect         { code, email }  -> connection
//   DELETE /api/telephony/frejun/connection                       -> 204
//
// The softphone routes are how the browser gets an access token for FreJun's
// dialer iframe without ever seeing the client secret or the refresh token.
//
// Playback deliberately has no endpoint here: a recording is served by
// /api/media/:key like every other private object, once the archive job has
// written the bytes and MediaAccessService knows a Call may own that key.

import { Header } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator';
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  FreJunConnectDtoSchema,
  SetTelephonyDutySchema,
  StartCallDtoSchema,
  type CallDto,
  type SoftphoneSessionState,
  type TelephonyDutyState,
  type TelephonySeatLookup,
  type TelephonySeatState,
} from '@shadhil/api-types';
import { BadRequestException } from '@nestjs/common';

import { randomBytes } from 'node:crypto';

import type { AuthedRequest } from '../auth/jwt-auth.guard';
import { CallsService } from './calls.service';
import { FrejunSeatService } from './frejun-seat.service';
import { FrejunSeatLookupService } from './frejun-seat-lookup.service';
import { FreJunCredentialsService, NeedsReconnectError } from './frejun-credentials.service';
import { FreJunOAuthError, buildAuthorizeUrl } from './frejun-oauth.client';

export type FreJunConnection = { frejunEmail: string; expiresAt: string };

@ApiTags('telephony')
@ApiBearerAuth('jwt')
@Controller('telephony')
export class TelephonyController {
  constructor(
    @Inject(CallsService) private readonly calls: CallsService,
    @Inject(FreJunCredentialsService) private readonly credentials: FreJunCredentialsService,
    @Inject(FrejunSeatService) private readonly seats: FrejunSeatService,
    @Inject(FrejunSeatLookupService) private readonly seatLookup: FrejunSeatLookupService,
  ) {}

  /**
   * Which call holds the shared line, for the Call button (T-SEAT-LOCK,
   * 2026-12-12). Polled by the lead page while it is open; the answer is one
   * indexed row and carries no phone number.
   */
  @Get('seat')
  @ApiOperation({ summary: 'Which call holds the shared account right now' })
  seat(@Req() req: AuthedRequest): Promise<TelephonySeatState> {
    return this.seats.liveSeat(req.user!);
  }

  /**
   * Resolve the shared account's FreJun `user_id` from its email (2026-12-14).
   *
   * The admin form used to ask for this id with a note saying FreJun shows it.
   * It does not: the dashboard has no such field, it exists only in the users
   * API. So the admin types the email they can see and the server asks FreJun.
   */
  @Get('seat/lookup')
  @ApiOperation({ summary: 'Resolve a FreJun agent id from the account email' })
  lookupSeat(
    @Req() req: AuthedRequest,
    @Query('email') email?: string,
  ): Promise<TelephonySeatLookup> {
    return this.seatLookup.lookup(req.user!, typeof email === 'string' ? email : '');
  }

  /**
   * Who is holding the shared FreJun account (T-FREJUN-ROTA, 2026-12-12). Read
   * by the admin card and by the lead page's Call copy, so both say the same
   * name.
   */
  @Get('duty')
  @ApiOperation({ summary: 'Who is on the shared FreJun account right now' })
  duty(@Req() req: AuthedRequest): Promise<TelephonyDutyState> {
    return this.seats.state(req.user!);
  }

  /**
   * Mark who holds the shared FreJun account. No vendor call: calls ring in that
   * account's web app, and the login is what routes them. Kept as its own PUT
   * because it is an org-wide handover with an audit row, not a form field.
   */
  @Put('duty')
  @ApiOperation({ summary: 'Mark who is on the shared FreJun account' })
  setDuty(@Req() req: AuthedRequest, @Body() body: unknown): Promise<TelephonyDutyState> {
    const parsed = SetTelephonyDutySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
      );
    }
    return this.seats.setDuty(req.user!, parsed.data.userId);
  }

  @Post('calls')
  @ApiOperation({ summary: 'Place one call to a lead from the org DID' })
  start(@Req() req: AuthedRequest, @Body() body: unknown): Promise<CallDto> {
    const parsed = StartCallDtoSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
      );
    }
    // req.user! matches every other controller: JwtAuthGuard sets it, and a
    // route without the guard would be a routing bug, not a caller error.
    return this.calls.start(req.user!, parsed.data.leadId);
  }

  @Get('leads/:leadId/calls')
  @ApiOperation({ summary: 'Call history for one lead, newest first' })
  list(@Req() req: AuthedRequest, @Param('leadId') leadId: string): Promise<CallDto[]> {
    return this.calls.listForLead(req.user!, leadId);
  }

  /**
   * Where FreJun's consent window lands. Public, because the window carries no
   * session of ours.
   *
   * It deliberately does NOT read `?code=` or `?email=`: the exchange happens
   * server to server from the `oauth-code` message the vendor posts to the
   * opener, and echoing a query string into a page we return would be an
   * injection for no benefit.
   */
  @Get('oauth/callback')
  @Public()
  @ApiExcludeEndpoint()
  @Header('Content-Type', 'text/html; charset=utf-8')
  oauthCallback(): string {
    return [
      '<!doctype html><html lang="en"><head><meta charset="utf-8">',
      '<title>FreJun connected</title>',
      '<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;',
      'min-height:100vh;margin:0;background:#f8f9fb;color:#0f172a}',
      'p{font-size:15px}</style></head><body><div style="text-align:center">',
      '<p><strong>FreJun is connected.</strong></p>',
      '<p>Close this window and go back to the CRM.</p>',
      '</div><script>setTimeout(function(){window.close()},1200)</script>',
      '</body></html>',
    ].join('');
  }

  /**
   * The browser's authorization for the dialer iframe. Never the refresh token.
   *
   * Always 200: "not connected" and "not configured" are ordinary states this
   * page asks about on every load, and a 4xx here would put an error in every
   * visitor's console for a condition that is not an error.
   */
  @Get('softphone-session')
  @ApiOperation({ summary: 'Softphone state, and an access token when connected' })
  session(@Req() req: AuthedRequest): Promise<SoftphoneSessionState> {
    return this.credentials.sessionState(req.user!);
  }

  /**
   * Where to send the browser for consent. The state is generated here and
   * echoed by FreJun in the `oauth-code` message, so the page can check that the
   * code it just received is the one it asked for.
   */
  @Get('frejun/authorize-url')
  @ApiOperation({ summary: 'URL for the FreJun consent window' })
  authorizeUrl(): { url: string; state: string } {
    const state = randomBytes(16).toString('hex');
    try {
      return { url: buildAuthorizeUrl(state), state };
    } catch (error) {
      if (error instanceof FreJunOAuthError) {
        throw new ServiceUnavailableException(error.message);
      }
      throw error;
    }
  }

  @Post('frejun/connect')
  @ApiOperation({ summary: 'Exchange a FreJun consent code for stored tokens' })
  connect(@Req() req: AuthedRequest, @Body() body: unknown): Promise<FreJunConnection> {
    const parsed = FreJunConnectDtoSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
      );
    }
    return this.guardReconnect(() =>
      this.credentials.connect(req.user!, parsed.data.code, parsed.data.email),
    );
  }

  @Delete('frejun/connection')
  @ApiOperation({ summary: 'Forget this user’s FreJun grant' })
  async disconnect(@Req() req: AuthedRequest): Promise<{ ok: true }> {
    await this.credentials.disconnect(req.user!);
    return { ok: true };
  }

  /** One place turns "the grant is gone" into a typed 409 the UI can act on. */
  private async guardReconnect<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof NeedsReconnectError) {
        throw new ConflictException({ code: 'FREJUN_RECONNECT_REQUIRED', message: error.message });
      }
      throw error;
    }
  }
}
