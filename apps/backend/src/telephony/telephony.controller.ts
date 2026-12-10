// Telephony REST surface. Two endpoints, both scoped to the caller's RLS
// context, both thin: the rules live in CallsService.
//
//   POST /api/telephony/calls            { leadId }  -> CallDto
//   GET  /api/telephony/leads/:leadId/calls          -> CallDto[]
//
// Playback deliberately has no endpoint here: a recording is served by
// /api/media/:key like every other private object, once the archive job has
// written the bytes and MediaAccessService knows a Call may own that key.

import { Body, Controller, Get, Inject, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { StartCallDtoSchema, type CallDto } from '@shadhil/api-types';
import { BadRequestException } from '@nestjs/common';

import type { AuthedRequest } from '../auth/jwt-auth.guard';
import { CallsService } from './calls.service';

@ApiTags('telephony')
@ApiBearerAuth('jwt')
@Controller('telephony')
export class TelephonyController {
  constructor(@Inject(CallsService) private readonly calls: CallsService) {}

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
}
