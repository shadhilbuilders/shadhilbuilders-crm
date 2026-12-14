// Telephony module: the seam's implementation, the placement service, the
// webhook event applier, and the softphone's credential lifecycle.
//
// Dependency direction is one-way on purpose: WebhooksModule imports
// TelephonyModule (the FreJun route needs the event applier and the parser).
// This module never imports WebhooksModule - a cycle here breaks Nest at boot
// with a message that names neither side.

import { Module } from '@nestjs/common';

import { PublicLeadsModule } from '../public-leads/public-leads.module';
import { CallEventsService } from './call-events.service';
import { CallsService } from './calls.service';
import { FrejunSeatService } from './frejun-seat.service';
import { FrejunSeatLookupService } from './frejun-seat-lookup.service';
import { FreJunCredentialsService } from './frejun-credentials.service';
import { InboundCallLeadService } from './inbound-call-lead.service';
import { FREJUN_OAUTH, FreJunOAuthClient } from './frejun-oauth.client';
import { FrejunProvider } from './frejun.provider';
import { RecordingArchiveService } from './recording-archive.service';
import { TelephonyController } from './telephony.controller';
import { TELEPHONY_PROVIDER } from './telephony.provider';

@Module({
  // PublicLeadsModule owns the lead-creation path a caller with no lead goes
  // through (project resolution, assignment engine, duplicate-phone rule).
  imports: [PublicLeadsModule],
  controllers: [TelephonyController],
  providers: [
    CallsService,
    CallEventsService,
    InboundCallLeadService,
    RecordingArchiveService,
    FreJunCredentialsService,
    FrejunSeatService,
    FrejunSeatLookupService,
    { provide: TELEPHONY_PROVIDER, useClass: FrejunProvider },
    // useFactory, not useClass: FreJunOAuthClient's constructor takes a fetch
    // for tests, and Nest's reflection would try to resolve it and fail at boot
    // (it did, in CI). A factory hands it the real fetch and nothing to resolve.
    { provide: FREJUN_OAUTH, useFactory: () => new FreJunOAuthClient() },
  ],
  exports: [CallsService, CallEventsService, FreJunCredentialsService, TELEPHONY_PROVIDER],
})
export class TelephonyModule {}
