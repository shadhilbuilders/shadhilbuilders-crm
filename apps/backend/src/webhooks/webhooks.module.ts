// Webhooks module - inbound from WhatsApp (Meta) and FreJun (telephony).
//
// T-E2b: the POST /whatsapp handler processes inbound WhatsApp events
// (status updates, text from known/unknown numbers, and MEDIA 2B inbound
// image/video/audio/document). The controller injects WhatsAppClient (to
// download inbound media) + StorageProvider (to persist it) and forwards to
// the chat/leads paths.
import { Module } from '@nestjs/common';

import { ChatModule } from '../chat/chat.module';
import { LeadsModule } from '../leads/leads.module';
import { PublicLeadsModule } from '../public-leads/public-leads.module';
import { TelephonyModule } from '../telephony/telephony.module';
import { WhatsAppClient } from '../whatsapp/whatsapp.client';

import {
  GraphLeadFetcher,
  LEADGEN_FETCHER,
  MetaLeadgenService,
  PrismaLeadgenEventStore,
} from './meta-leadgen.service';
import { WebhooksController } from './webhooks.controller';
import { WhatsAppInboundLeadService } from './whatsapp-inbound-lead.service';

@Module({
  // An inbound customer message notifies the lead's owner and co-owner, and
  // this controller is where that message is created (2026-11-23).
  //
  // LeadsModule (2026-11-28): a customer's RESCHEDULE reply moves the lead
  // through the real state machine. NotificationsService is @Global, so the
  // confirm arm needs no import here.
  // TelephonyModule (2026-12-11): the FreJun route needs CallEventsService and
  // TELEPHONY_PROVIDER. Both are @Optional() on the controller, so a missing
  // import does not fail at boot - it fails at the first real delivery with
  // 503 "Telephony is not wired in this process", which is exactly what
  // production did before this line existed. webhooks.module.test.ts pins it.
  imports: [ChatModule, LeadsModule, PublicLeadsModule, TelephonyModule],
  controllers: [WebhooksController],
  providers: [
    // Construct once from env (same factory the WhatsappModule uses) so the
    // webhook controller can download inbound media.
    {
      provide: WhatsAppClient,
      useFactory: () => WhatsAppClient.fromEnv(),
    },
    // Facebook Lead Ads (2026-12-04): dedup + Graph fetch + PublicLeadsService.
    PrismaLeadgenEventStore,
    MetaLeadgenService,
    // WhatsApp inbound → Lead (2026-12-10). Same PublicLeadsService the leadgen
    // path uses, so a chat-born lead is assigned by the same engine.
    WhatsAppInboundLeadService,
    {
      provide: LEADGEN_FETCHER,
      useFactory: () => GraphLeadFetcher.fromEnv(),
    },
  ],
})
export class WebhooksModule {}
