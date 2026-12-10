// Telephony module: the seam's implementation, the placement service, and the
// webhook event applier.
//
// Dependency direction is one-way on purpose: WebhooksModule imports
// TelephonyModule (the FreJun route needs the event applier and the parser).
// This module never imports WebhooksModule - a cycle here breaks Nest at boot
// with a message that names neither side.

import { Module } from '@nestjs/common';

import { CallEventsService } from './call-events.service';
import { CallsService } from './calls.service';
import { FrejunProvider } from './frejun.provider';
import { RecordingArchiveService } from './recording-archive.service';
import { TelephonyController } from './telephony.controller';
import { TELEPHONY_PROVIDER } from './telephony.provider';

@Module({
  controllers: [TelephonyController],
  providers: [
    CallsService,
    CallEventsService,
    RecordingArchiveService,
    { provide: TELEPHONY_PROVIDER, useClass: FrejunProvider },
  ],
  exports: [CallsService, CallEventsService, TELEPHONY_PROVIDER],
})
export class TelephonyModule {}
