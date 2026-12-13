// Internal messages controller - the Messages inbox (2026-12-13).
//
// Internal notes are Message rows with kind = INTERNAL: staff-only records about
// a lead. They never enqueue WhatsApp and the buyer never sees them, so they are
// a different product surface from the WhatsApp inbox and get their own route
// prefix (`/internal-messages`) rather than sharing `chat/conversations`.
//
// Sharing ChatService behind it is the reuse that matters; sharing the route
// prefix is not. A separate controller also removes the static-route-before-
// `:leadId` ordering hazard entirely (there is no `:leadId` sibling here - the
// thread route is the only dynamic segment in this controller and is declared
// last anyway).
//
// ACCESS: this controller deliberately adds NO role logic. Read scope IS the
// Message RLS policy (policies.sql message_select_team): ADMIN/OWNER see every
// lead in the org, a MANAGER sees the leads of the teams they manage plus their
// own, a TELECALLER/SALES_EXEC sees only leads they own or co-own. The service
// queries run inside withRlsContext, so the database - not a second statement of
// the rules - decides which threads and notes exist for this caller.
import { BadRequestException, Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InternalMessagesQuerySchema, type InternalMessagesResult } from '@shadhil/api-types';
import { z } from 'zod';

import type { AuthedRequest } from '../auth/jwt-auth.guard';
import { ChatService, type MessageListResult } from './chat.service';

@ApiTags('internal-messages')
@ApiBearerAuth('jwt')
@Controller('internal-messages')
export class InternalMessagesController {
  constructor(@Inject(ChatService) private readonly chat: ChatService) {}

  private static readonly CUID_RE = z.cuid2();

  /**
   * GET /api/internal-messages/conversations - one row per lead that has at
   * least one internal note this caller may read, newest note first, with the
   * caller's unread state and a total-unread thread count for the nav badge.
   */
  @Get('conversations')
  @ApiOperation({
    summary:
      'List leads with internal notes (Messages inbox): newest first, server-paged, lead-name search, per-viewer unread and total unread threads.',
  })
  async conversations(
    @Req() req: AuthedRequest,
    @Query() query: Record<string, string | undefined>,
  ): Promise<InternalMessagesResult> {
    // Coerce query strings (the BFF forwards them verbatim) through the Zod
    // schema so limit/offset arrive as numbers.
    const parsed = InternalMessagesQuerySchema.safeParse({
      search: query['search'],
      projectId: query['projectId'],
      limit: query['limit'],
      offset: query['offset'],
    });
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`),
      );
    }
    return this.chat.listInternal(req.user!, parsed.data);
  }

  /** GET /api/internal-messages/:leadId - the internal-notes thread for one lead. */
  @Get(':leadId')
  @ApiOperation({
    summary:
      'List internal notes on a lead (chronological). Reads through the same ChatService thread path as WhatsApp, fixed to kind = INTERNAL.',
  })
  async list(
    @Req() req: AuthedRequest,
    @Param('leadId') leadId: string,
  ): Promise<MessageListResult> {
    if (!InternalMessagesController.CUID_RE.safeParse(leadId).success) {
      throw new BadRequestException(`Invalid leadId: ${leadId}`);
    }
    return this.chat.listInternalThread(req.user!, leadId, 200);
  }
}
