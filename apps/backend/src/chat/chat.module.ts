// Chat module - message history + send for the Lead detail page.
//
// T-CHAT (2026-09-07): replaces the Phase-1 stub. The web page
// already wires to GET /api/chat/:leadId and POST /api/chat/send via
// useMessages/useSendMessage; this module lights them up.
//
// ChatService doesn't depend on LeadsService today (chat messages
// don't drive lead state transitions in Phase 1), so no
// LeadsModule import is needed. If T-CHAT ever needs to drive a
// lead transition (e.g. inbound WA message that confirms a visit),
// add LeadsModule to imports and @Inject(LeadsService) on the
// service constructor.
import { Module } from '@nestjs/common';

import { UsersModule } from '../users/users.module';

import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { InboundChatNotifierService } from './inbound-chat-notifier.service';
import { InternalMessagesController } from './internal-messages.controller';

@Module({
  // T-MENTION-TARGET (2026-09-29): ChatService injects UsersService to bound
  // @mention targets to the actor's team scope (the picker's own source), so
  // the module must import it or DI resolves the @Optional() dep to undefined
  // and the bound silently disappears in production while tests stay green.
  imports: [UsersModule],
  controllers: [ChatController, InternalMessagesController],
  // InboundChatNotifierService is exported for the WhatsApp webhook: an inbound
  // customer message has to reach the lead's owner and co-owner, and the
  // webhook is where that message is created.
  providers: [ChatService, InboundChatNotifierService],
  exports: [ChatService, InboundChatNotifierService],
})
export class ChatModule {}
