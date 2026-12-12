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

import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  FreJunConnectDtoSchema,
  StartCallDtoSchema,
  type CallDto,
  type SoftphoneSessionDto,
} from '@shadhil/api-types';
import { BadRequestException } from '@nestjs/common';

import type { AuthedRequest } from '../auth/jwt-auth.guard';
import { CallsService } from './calls.service';
import { FreJunCredentialsService, NeedsReconnectError } from './frejun-credentials.service';

export type FreJunConnection = { frejunEmail: string; expiresAt: string };

@ApiTags('telephony')
@ApiBearerAuth('jwt')
@Controller('telephony')
export class TelephonyController {
  constructor(
    @Inject(CallsService) private readonly calls: CallsService,
    @Inject(FreJunCredentialsService) private readonly credentials: FreJunCredentialsService,
  ) {}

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

  /** The browser's authorization for the dialer iframe. Never the refresh token. */
  @Get('softphone-session')
  @ApiOperation({ summary: 'A short-lived FreJun access token for the softphone' })
  async session(@Req() req: AuthedRequest): Promise<SoftphoneSessionDto> {
    if (!FreJunCredentialsService.cryptoReady()) {
      // A missing key is an operator problem. Saying so beats a 500 the
      // telecaller cannot act on.
      throw new ServiceUnavailableException('Telephony is not configured on this server');
    }
    return this.guardReconnect(() => this.credentials.session(req.user!));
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
