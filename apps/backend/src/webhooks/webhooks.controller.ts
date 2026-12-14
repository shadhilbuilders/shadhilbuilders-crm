// Webhooks controller - inbound from WhatsApp (Meta) and FreJun (telephony).
//
// Routes are @Public() BY DESIGN (AR-8): these receive calls from
// Meta/FreJun servers, not authenticated users. Auth is the WhatsApp
// signature guard (HMAC-SHA256 of the raw body via WA_APP_SECRET)
// and the FreJun signature mechanism (TBD). The GET verify-handshake
// uses a shared token in the URL (hub.verify_token).
//
// T-E2b (2026-09-04): WhatsApp inbound handler - full implementation.
//
//   GET  /api/webhooks/whatsapp  - Meta verify-handshake (echo challenge)
//   POST /api/webhooks/whatsapp  - Inbound events
//     • Status updates (sent/delivered/read/failed) - update the
//       matching OutboundMessage by metaMessageId
//     • Inbound text messages from KNOWN leads - write a Message
//       row (channel=WHATSAPP, direction=INBOUND, body=Meta text)
//     • Inbound text messages from UNKNOWN numbers - upsert a
//       WhatsappUnknownContact row for telecaller follow-up. We
//       deliberately do NOT auto-create a Lead (per the T-E2b
//       product decision: lead creation is a manual telecaller
//       action, not automatic from WA inbound).
//
//   POST /api/webhooks/frejun - FreJun inbound (still stubbed)
//
// The handler runs as CRON_SERVICE (no RLS user context) because
// the sender is Meta/the system, not a staff user. CRON_SERVICE
// has full RLS bypass on WebhookEvent, WhatsappUnknownContact,
// and the targeted CRON_SERVICE bypass policies on Message and
// OutboundMessage for the relevant operations.
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Logger,
  Optional,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';

import { tryParsePhone, SEAT_CALL_MAX_AGE_MS, type CallNotificationType } from '@shadhil/api-types';

import { Public } from '../auth/public.decorator';
import { prisma as barePrisma, withRlsContext, type PrismaClient } from '@shadhil/database';
import { cronContextFor, listOrganizationIds } from '../common/cron-orgs';
import { STORAGE_PROVIDER } from '../storage/storage.tokens';
import type { StorageProvider } from '../storage/storage.provider';
import { InboundChatNotifierService } from '../chat/inbound-chat-notifier.service';
import { WhatsAppClient } from '../whatsapp/whatsapp.client';
import { parseVisitReply, type VisitReplyIntent } from '../whatsapp/visit-reply';
import { NotificationsService } from '../notifications/notifications.service';
import { LIVE_CALL_STATUSES } from '../telephony/frejun-seat.service';
import { LeadsService } from '../leads/leads.service';
import { formatVisitWhen, recordSystemActivity } from '../leads/lead-activity';
import { resolveVisitStakeholders } from '../visits/visit-recipients';
import { type JwtPayload } from '@shadhil/auth';

import { FrejunSignatureGuard } from './frejun-signature.guard';
import { SkipWaSignatureCheck, WhatsappSignatureGuard } from './whatsapp-signature.guard';
import { CallEventsService, type AppliedCallEvent } from '../telephony/call-events.service';
import { TELEPHONY_PROVIDER, type TelephonyProvider } from '../telephony/telephony.provider';
import { MetaLeadgenService } from './meta-leadgen.service';
import { WhatsAppInboundLeadService } from './whatsapp-inbound-lead.service';
import { readInboundBody, type MetaInboundMessage } from './inbound-message-body';

// ─── Meta envelope shape (subset we use) ─────────────────────────────
// Reference: https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/components
// The full payload is deeply nested. We only care about:
//
//   body.object = "whatsapp_business_account"
//   body.entry[].changes[].field = "messages"
//   body.entry[].changes[].value {
//     metadata: { phone_number_id, display_phone_number },
//     contacts: [{ profile: { name }, wa_id }],
//     messages:  [{ from, id, timestamp, type, text: { body } }],
//     statuses:  [{ id, status, timestamp, recipient_id, errors? }],
//   }
//
// The controller is intentionally schema-loose: it does runtime
// narrowing via small guards, not Zod (which would inflate the
// dep surface for a webhook whose only consumer is Meta).

type MetaEnvelope = {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
        messages?: Array<{
          from?: string;
          id?: string;
          timestamp?: string | number;
          type?: string;
          text?: { body?: string };
          // (image/video/audio/document/interactive/button/...) are
          // not yet supported in T-E2b - we accept them but ignore.
          [k: string]: unknown;
        }>;
        statuses?: Array<{
          id?: string;
          status?: string;
          timestamp?: string | number;
          recipient_id?: string;
          errors?: Array<{ code?: number; title?: string }>;
        }>;
      };
    }>;
  }>;
};

/** The lead facts an inbound message needs: who owns it and where it lives. */
type InboundLeadRow = {
  id: string;
  name: string | null;
  ownerId: string;
  coOwnerId: string | null;
  projectId: string;
};

type ProcessingResult = {
  received: boolean;
  deduped: number;
  messagesCreated: number;
  statusesUpdated: number;
  unknownContactsUpserted: number;
  ignored: number;
  errors: string[];
};

// ─── Meta Page (Lead Ads) envelope shape (subset we use) ─────────────
// Reference: https://developers.facebook.com/docs/marketing-api/guides/lead-ads/
// A `leadgen` change carries only the id; the answers are fetched from the
// Graph API by MetaLeadgenService. page_id rides on the entry, not the value,
// so the controller threads it down.
//
//   body.object = "page"
//   body.entry[].id = <page_id>
//   body.entry[].changes[].field = "leadgen"
//   body.entry[].changes[].value = { leadgen_id, page_id?, form_id?, ad_id?, created_time? }
type PageEnvelope = {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: Record<string, unknown> & {
        leadgen_id?: string | number;
        page_id?: string | number;
      };
    }>;
  }>;
};

type FacebookInboundResult = {
  created: number;
  duplicate: number;
  rejected: number;
  ignored: number;
  retrying: boolean;
};

/** Meta's failure explanation as one line, or null when it gave none. */
export function describeMetaErrors(
  errors:
    | { code?: number; title?: string; message?: string; error_data?: { details?: string } }[]
    | undefined,
): string | null {
  if (errors === undefined || errors.length === 0) return null;
  return errors
    .slice(0, 3)
    .map((e) => {
      const head = [e.code === undefined ? null : `#${e.code}`, e.title, e.message]
        .filter((part) => part !== undefined && part !== null && part !== '')
        .join(' ');
      const detail = e.error_data?.details;
      return detail === undefined ? head : `${head}: ${detail}`;
    })
    .join(' | ')
    .slice(0, 500);
}

@ApiTags('webhooks')
@Controller('webhooks')
@UseGuards(WhatsappSignatureGuard)
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    // MEDIA (2026-09-17, 2B): inbound media (image/doc/audio) - the client
    // downloads bytes from Meta, the storage provider persists them, and the
    // resulting Message row carries the mediaUrl for the chat pane.
    // @Optional so the DB-backed text-path test constructs the controller
    // without them (text handling doesn't touch these).
    @Optional()
    @Inject(WhatsAppClient)
    private readonly whatsapp?: WhatsAppClient,
    @Optional()
    @Inject(STORAGE_PROVIDER)
    private readonly storage?: StorageProvider,
    // 2026-11-23: inbound customer messages now alert the lead's owner and
    // co-owner (inbox + push). @Optional() so the DB-backed text-path test can
    // still construct the controller without the chat module.
    @Optional()
    @Inject(InboundChatNotifierService)
    private readonly chatNotifier?: InboundChatNotifierService,
    // T-WA-VISIT-REPLY (2026-11-28): a customer's "YES" / "RESCHEDULE" is an
    // answer to the visit reminder, so the people accountable for the visit have
    // to hear about it. Both are @Optional() for the same reason as the rest:
    // most of what this controller does (dedupe, status receipts, media) needs
    // neither, and every older test constructs it with no arguments.
    @Optional()
    @Inject(NotificationsService)
    private readonly notifications?: NotificationsService,
    @Optional()
    @Inject(LeadsService)
    private readonly leads?: LeadsService,
    // 2026-12-04: Facebook/Meta Lead Ads. @Optional() for the same reason as the
    // rest - the DB-backed WhatsApp tests construct this controller with no
    // arguments, and the leadgen path is injected only in the real module.
    @Optional()
    @Inject(MetaLeadgenService)
    private readonly metaLeadgen?: MetaLeadgenService,
    // 2026-12-10: a message from a number with no lead now creates the lead (and
    // therefore an owner and a team) instead of an ownerless triage contact.
    // @Optional() so every older test keeps constructing this with no arguments;
    // when it is absent the handler degrades to the old triage path.
    @Optional()
    @Inject(WhatsAppInboundLeadService)
    private readonly inboundLeads?: WhatsAppInboundLeadService,
    // 2026-12-11: FreJun telephony. @Optional() for the same reason as every
    // other dependency here - the older tests construct this controller with no
    // arguments, and the handler degrades to 503 rather than pretending to
    // accept a delivery it cannot process.
    @Optional()
    @Inject(CallEventsService)
    private readonly callEvents?: CallEventsService,
    @Optional()
    @Inject(TELEPHONY_PROVIDER)
    private readonly telephony?: TelephonyProvider,
  ) {}

  // ── GET handshake ─────────────────────────────────────────────────
  // Meta's verify-handshake: GET ?hub.mode=subscribe&hub.verify_token=X&hub.challenge=Y
  // The signature guard passes GETs through (no body to sign), and
  // this handler echoes the challenge only when the token matches.
  @Public()
  @Get('whatsapp')
  verify(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ): string {
    const expected = process.env['WA_WEBHOOK_VERIFY_TOKEN'];
    if (mode === 'subscribe' && expected && token === expected && challenge) {
      return challenge;
    }
    // Fail loudly so Meta retries and the operator sees the broken
    // config in the dashboard. Returning 403 would be more RESTful
    // but a thrown error surfaces the same code with a clearer
    // log line; either way Meta will retry.
    throw new Error(
      'WhatsApp webhook verification failed: hub.mode/hub.verify_token mismatch or WA_WEBHOOK_VERIFY_TOKEN unset',
    );
  }

  // ── POST inbound ──────────────────────────────────────────────────
  // Always 200 on success - Meta retries events with non-2xx
  // responses up to 7 days. Internal errors are caught and logged
  // but the response is still 200, so Meta doesn't keep hammering
  // a temporarily-failing handler.
  @Public()
  @Post('whatsapp')
  async whatsappInbound(@Body() body: MetaEnvelope): Promise<ProcessingResult> {
    const result: ProcessingResult = {
      received: true,
      deduped: 0,
      messagesCreated: 0,
      statusesUpdated: 0,
      unknownContactsUpserted: 0,
      ignored: 0,
      errors: [],
    };

    if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) {
      // Not a WA event (e.g. test ping, wrong subscription). Ack so
      // Meta doesn't retry, log so we can investigate.
      this.logger.warn(`WhatsApp inbound: not a WA event (object=${body?.object})`);
      return result;
    }

    // Flatten the nested envelope. The handler iterates each
    // (message, status) event and processes it independently - a
    // failure in one event must not block the others.
    //
    // Which of our numbers the event came from rides only in the payload. It is
    // captured here so the summary line below can name it: with more than one
    // sender live, "an event arrived" and "an event arrived for the number the
    // customer actually wrote to" are different facts.
    let phoneNumberId: string | undefined;
    for (const entry of body.entry) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'messages' || !change.value) continue;
        phoneNumberId = change.value.metadata?.phone_number_id ?? phoneNumberId;

        // Status updates first - they're cheap and independent of
        // any DB lookup.
        for (const status of change.value.statuses ?? []) {
          try {
            const updated = await this.handleStatusUpdate(status, change.value.metadata);
            if (updated) result.statusesUpdated += 1;
            else result.ignored += 1;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.logger.error(`status update failed: ${msg}`);
            result.errors.push(`status: ${msg}`);
          }
        }

        // Inbound messages second - each is one webhook event.
        for (const message of change.value.messages ?? []) {
          try {
            // The sender's own WhatsApp profile name rides on `contacts`, not on
            // the message. It is the only human-readable clue about who wrote in
            // when the number is new, so it is threaded through for the lead note.
            const profileName = change.value.contacts?.[0]?.profile?.name ?? null;
            const r = await this.handleInboundMessage(message, profileName);
            if (r === 'deduped') result.deduped += 1;
            else if (r === 'message') result.messagesCreated += 1;
            // T-WA-INBOX: an unknown number's inbound is now BOTH a triage
            // contact and a stored message, so it increments both counters.
            else if (r === 'unknown-contact-message') {
              result.messagesCreated += 1;
              result.unknownContactsUpserted += 1;
            } else if (r === 'unknown-contact') result.unknownContactsUpserted += 1;
            else result.ignored += 1;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.logger.error(`inbound message failed: ${msg}`);
            result.errors.push(`message: ${msg}`);
          }
        }
      }
    }

    // One line per POST, ALWAYS - not only when something failed. "Did Meta call
    // us at all" is the first question in every inbound investigation, and the
    // success path used to be silent: on 2026-12-10 the only way to tell a
    // dropped delivery from a rejected one was to query the database and take
    // the absence of rows as evidence. Signature mismatches log their own line
    // in the guard; this one covers everything that got past it.
    const summary =
      `phone_number_id=${phoneNumberId ?? '?'} msg=${result.messagesCreated} ` +
      `status=${result.statusesUpdated} unknown=${result.unknownContactsUpserted} ` +
      `ignored=${result.ignored} deduped=${result.deduped} errors=${result.errors.length}`;
    if (result.errors.length > 0) {
      this.logger.warn(`WhatsApp inbound: ${summary}`);
    } else {
      this.logger.log(`WhatsApp inbound: ${summary}`);
    }
    return result;
  }

  /**
   * Orgs to probe when resolving an inbound message or a status callback.
   * PUBLIC_ORG_ID comes first so a single-tenant deployment costs one query.
   *
   * T-WA-MULTITENANT (2026-11-19): both webhook paths used to run entirely
   * inside PUBLIC_ORG_ID's RLS context. The status UPDATE then matched nothing
   * for any other org (the outbox row sat at SENT while Meta had already
   * reported delivered) and an inbound reply from another org's lead was filed
   * as an unknown contact in the PUBLIC org. Meta tells us which number the
   * event came from, never which tenant, so the phone number is the only join
   * we have: probe each org's own RLS context and take the one that matches.
   */
  private async webhookOrgIds(): Promise<string[]> {
    const publicOrgId = process.env['PUBLIC_ORG_ID'] ?? '';
    let all: string[] = [];
    try {
      all = await listOrganizationIds(barePrisma);
    } catch (err) {
      // Never fail the webhook on this: Meta retries for days and a retry storm
      // helps nobody. Falling back to PUBLIC_ORG_ID keeps single-tenant working.
      this.logger.error(
        `webhook: could not list organizations, falling back to PUBLIC_ORG_ID: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (publicOrgId.length === 0) return all;
    return [publicOrgId, ...all.filter((id) => id !== publicOrgId)];
  }

  /**
   * Find the lead that holds this phone, checking each org's own RLS context.
   *
   * The phone is the only join Meta gives us (it never says which tenant), and
   * `Lead.phoneE164` is unique per org rather than globally, so the answer is a
   * list, not a row: the first match wins and every match is returned so the
   * caller can log the ambiguity instead of silently picking one.
   */
  private async findLeadForPhone(
    orgIds: string[],
    phoneE164: string,
  ): Promise<{ lead: InboundLeadRow | null; owningOrgId: string; matchedOrgIds: string[] }> {
    let owningOrgId = process.env['PUBLIC_ORG_ID'] ?? '';
    let lead: InboundLeadRow | null = null;
    const matchedOrgIds: string[] = [];
    for (const candidateOrgId of orgIds) {
      const hit = await withRlsContext(
        barePrisma,
        {
          userId: 'CRON_SERVICE',
          role: 'CRON_SERVICE',
          organizationId: candidateOrgId,
        },
        (tx) =>
          tx.lead.findFirst({
            where: { phoneE164, organizationId: candidateOrgId },
            // owner/co-owner are the two people this lead belongs to, and an
            // inbound message has to reach both of them.
            select: {
              id: true,
              name: true,
              ownerId: true,
              coOwnerId: true,
              projectId: true,
            },
          }),
      );
      if (hit !== null) {
        matchedOrgIds.push(candidateOrgId);
        if (lead === null) {
          lead = hit;
          owningOrgId = candidateOrgId;
        }
      }
    }
    return { lead, owningOrgId, matchedOrgIds };
  }

  /** One number that is a lead in two orgs is genuinely ambiguous; say so once. */
  private warnIfAmbiguousOrg(
    phoneE164: string,
    matchedOrgIds: string[],
    owningOrgId: string,
  ): void {
    if (matchedOrgIds.length <= 1) return;
    this.logger.warn(
      `[whatsapp] inbound from ${phoneE164} matches leads in ${matchedOrgIds.join(
        ', ',
      )} - routing to ${owningOrgId}. Same number, multiple tenants; pick manually if this is wrong.`,
    );
  }

  /**
   * Carry a Meta receipt onto the site-update delivery row it belongs to.
   *
   * The staff row reads `SiteUpdateDelivery.status`, and until now only the send
   * path ever wrote it, so a delivered message still said "Sent". SENT means
   * "Meta accepted"; DELIVERED and READ are what actually happened on the phone.
   *
   * FORWARD ONLY. Receipts arrive out of order (read can land before delivered,
   * and Meta retries them), so each transition names the states it may come
   * from: DELIVERED from SENT, READ from SENT or DELIVERED, FAILED from SENT.
   * Without that guard a late "delivered" would replace "read" and quietly
   * un-read a message the buyer had already opened.
   *
   * Never touches a row that has not been accepted yet. A delivery that is still
   * PENDING belongs to the send path (which is mid-retry), and one that is
   * SKIPPED_* has no wamid at all - the join simply matches nothing.
   *
   * SENT is deliberately not a receipt this can receive: Meta's "sent" callback
   * says nothing the worker has not already written, so the caller skips it. It
   * used to be modelled here as a from-state of `d.status = 'NEVER'`, a value
   * that is not in the enum - so Postgres rejected the statement (22P02), the
   * whole receipt transaction rolled back, and every send in production logged
   * an ERROR. The type below is what stops that from coming back.
   */
  private async reportToDelivery(
    tx: { $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<number> },
    wamid: string,
    receipt: 'DELIVERED' | 'READ' | 'FAILED',
    receivedAt: Date,
  ): Promise<void> {
    // From-states per receipt. A lookup table, not string building: every value
    // is a literal in this file, so nothing here can be influenced by the
    // webhook payload.
    const from: Record<typeof receipt, string> = {
      DELIVERED: "d.status = 'SENT'",
      READ: "d.status IN ('SENT', 'DELIVERED')",
      // Accepted, then refused by Meta (undeliverable, re-engagement window,
      // quality). Same word the worker uses, because the meaning is the same:
      // the buyer never got it.
      FAILED: "d.status = 'SENT'",
    };
    const errorCode = receipt === 'FAILED' ? `, "errorCode" = 'SEND_FAILED'` : '';
    // Stamps ride on the same statement as the status, from Meta's own
    // timestamp: this is when the phone did the thing, not when this worker
    // drained the webhook. The from-state guard still applies, so the first
    // delivery stands and a replayed receipt cannot move either time.
    const stamps: Record<typeof receipt, { set: string; bindsStamp: boolean }> = {
      DELIVERED: { set: `, "deliveredAt" = $3::timestamptz`, bindsStamp: true },
      // A read proves delivery. When the delivered receipt never arrived, the
      // read time is the only evidence we have, and it understates the wait
      // (a 0 gap) instead of inventing one or going negative.
      READ: {
        set: `, "readAt" = $3::timestamptz, "deliveredAt" = COALESCE(d."deliveredAt", $3::timestamptz)`,
        bindsStamp: true,
      },
      FAILED: { set: errorCode, bindsStamp: false },
    };
    const { set, bindsStamp } = stamps[receipt];
    await tx.$executeRawUnsafe(
      `UPDATE "SiteUpdateDelivery" d
          SET "status" = $1::"SiteUpdateDeliveryStatus"${set}
         FROM "OutboundMessage" o
        WHERE o."siteUpdateDeliveryId" = d.id
          AND o."wamid" = $2
          AND ${from[receipt]}`,
      receipt,
      wamid,
      ...(bindsStamp ? [receivedAt.toISOString()] : []),
    );
  }

  /** Meta accepted, delivered, read or refused a message we sent. */
  private async handleStatusUpdate(
    status: {
      id?: string;
      status?: string;
      recipient_id?: string;
      timestamp?: string | number;
      /** Present on `failed` receipts; the only explanation Meta gives. */
      errors?: {
        code?: number;
        title?: string;
        message?: string;
        error_data?: { details?: string };
      }[];
    },
    metadata: { phone_number_id?: string } | undefined,
  ): Promise<boolean> {
    if (!status.id || !status.status) return false;
    // Captured before the closures below: narrowing on `status.id` does not
    // survive into an async callback, and the wamid is the whole correlation.
    const wamid = status.id;
    const receiptAt = metaTimestampToDate(status.timestamp);
    const ourStatus = mapMetaStatus(status.status);
    if (ourStatus === null) {
      // Unknown Meta status (e.g. a new one they add). Log and ignore.
      this.logger.warn(`Unknown Meta status: ${status.status} (wamid=${status.id})`);
      return false;
    }

    // Try each org until one owns the outbox row. The update carries no org
    // predicate, so RLS decides what it can see - one context per org is the
    // only way to reach rows outside PUBLIC_ORG_ID.
    const orgIds = await this.webhookOrgIds();
    for (const organizationId of orgIds) {
      const updated = await withRlsContext(
        barePrisma,
        // cronContextFor, not a hand-written literal: the delivery row's policy
        // also checks app.user_id = 'cron-service', and this block now writes
        // that table too. One context, both tables, one place that defines it.
        cronContextFor(organizationId),
        async (tx) => {
          // The REASON, not just the word (2026-11-24). A failed receipt used to
          // leave the row saying FAILED with no explanation anywhere, which is
          // unfalsifiable: the outbox had logged "accepted", Meta had answered
          // 200, and nothing recorded what went wrong after that. Meta puts its
          // only explanation in `errors`, so it is kept.
          const failureText = ourStatus === 'FAILED' ? describeMetaErrors(status.errors) : null;
          if (failureText !== null) {
            this.logger.warn(`[whatsapp] delivery failed for wamid=${wamid}: ${failureText}`);
          }
          const outboxUpdated = await tx.$executeRawUnsafe(
            `UPDATE "OutboundMessage"
                SET status = $1::"OutboundStatus"${failureText === null ? '' : ', "lastError" = $3'}
              WHERE "wamid" = $2`,
            ourStatus,
            wamid,
            ...(failureText === null ? [] : [failureText]),
          );
          if (outboxUpdated === 0) return 0;
          // "sent" is the worker's own word for accepted, and it is already on
          // the row. There is nothing for the delivery row to move forward to,
          // so the receipt stops here instead of running a statement that can
          // only fail.
          if (ourStatus !== 'SENT') {
            await this.reportToDelivery(tx, wamid, ourStatus, receiptAt);
          }
          return outboxUpdated;
        },
      );
      if (updated > 0) return true;
    }

    // Could be: (a) a status for a message we never sent (test event, recovery
    // from a different system), (b) a status arriving after the OutboundMessage
    // row was deleted, or (c) a send from a different database entirely (a dev
    // box pointed at the same Meta app). Log so we can spot patterns.
    this.logger.debug(
      `No OutboundMessage matches wamid=${status.id} (status=${status.status}, phone_number_id=${
        metadata?.phone_number_id ?? '?'
      }) across ${orgIds.length} org(s)`,
    );
    return false;
  }

  // ── Inbound message handler ───────────────────────────────────────
  // Returns one of: 'message' (known lead, Message row created),
  // 'unknown-contact' (unknown number, WhatsappUnknownContact row
  // upserted), 'deduped' (already processed), 'ignored' (e.g. not a
  // text/message-supported media type, or no message id).
  private async handleInboundMessage(
    message: MetaInboundMessage & {
      from?: string;
      id?: string;
      timestamp?: string | number;
    },
    /** Sender's WhatsApp profile name, when Meta sent one. */
    profileName?: string | null,
  ): Promise<'message' | 'unknown-contact' | 'unknown-contact-message' | 'deduped' | 'ignored'> {
    if (!message.id || !message.from) return 'ignored';
    const externalId = message.id;
    // One parser for every inbound number. Meta sends international digits, so
    // this reads them as E.164 and never guesses a country. A value that cannot
    // be parsed is still answered 200 to Meta (a non-200 makes it retry
    // forever), but it is recorded as an unknown contact rather than dropped:
    // a counter nobody reads is still a lost customer.
    const inbound = tryParsePhone({ source: 'e164', digits: String(message.from) });
    if (!inbound.ok) {
      this.logger.error(
        `WhatsApp inbound: unparseable from=${String(message.from)} reason=${inbound.reason}`,
      );
      return 'ignored';
    }
    const phoneE164 = inbound.value.e164;

    const isText = message.type === 'text' && typeof message.text?.body === 'string';
    // MEDIA (2B): supported inbound media types carry a Meta media id.
    const mediaInfo = isText ? null : extractMedia(message);

    // T-WA-MULTITENANT (2026-11-19): resolve the owning org BEFORE writing
    // anything. The handler used to stamp every row with PUBLIC_ORG_ID, which
    // buried replies from any other org's lead as unknown contacts in the
    // public org. An unknown number still falls back to PUBLIC_ORG_ID: Meta
    // never tells us which tenant an unknown sender belongs to, and inventing
    // one would be worse than the fallback.
    //
    // T-PHONE-PER-ORG (2026-11-19): Lead.phoneE164 is unique per org now, not
    // globally, so the phone no longer identifies the tenant by itself - this
    // loop is what does. If the same number is a lead in two orgs the inbound
    // is genuinely ambiguous (Meta sends no tenant hint), so we take the first
    // match and log both, because silence here would look like a routing bug.
    const orgIds = await this.webhookOrgIds();
    const resolution = await this.findLeadForPhone(orgIds, phoneE164);
    let lead = resolution.lead;
    let owningOrgId = resolution.owningOrgId;
    this.warnIfAmbiguousOrg(phoneE164, resolution.matchedOrgIds, owningOrgId);

    // T-WA-AUTOLEAD (2026-12-10): a number with no lead becomes one, assigned by
    // the same engine a landing enquiry uses. Before this the number was filed as
    // a triage contact with no owner and no team: only admins could see the
    // thread, so the person who should have replied was never told about it, and
    // none of the visibility rules that already govern every other thread applied
    // to it. A chat-born lead is an ordinary lead and inherits all of them.
    if (lead === null && this.inboundLeads !== undefined) {
      const createdLeadId = await this.inboundLeads.ensureLead({ phoneE164, profileName });
      if (createdLeadId !== null) {
        // Re-read instead of building the row here: the lead now carries the
        // owner, co-owner and project the assignment engine chose, and those are
        // exactly what the message and the notification depend on.
        const afterCreate = await this.findLeadForPhone(orgIds, phoneE164);
        lead = afterCreate.lead;
        owningOrgId = afterCreate.owningOrgId;
        this.warnIfAmbiguousOrg(phoneE164, afterCreate.matchedOrgIds, owningOrgId);
      }
    }

    // Filled INSIDE the transaction, consumed after it commits: the
    // notification must describe a row that actually exists, and an emit for a
    // rolled-back insert would be a lie the recipient cannot check.
    let stored: { body: string; mediaType: string | null; filename: string | null } | null = null;
    // Same rule for the unknown-number branch, kept separately because it has
    // no lead to anchor the notification to (2026-12-08).
    let unknownStored: { body: string; mediaType: string | null; filename: string | null } | null =
      null;
    // T-WA-VISIT-REPLY (2026-11-28): the customer may be answering the visit
    // reminder. Text only, known leads only: a photo caption is a photo, and an
    // unknown number was never asked the question.
    const replyIntent: VisitReplyIntent | null =
      lead !== null && isText ? parseVisitReply(message.text!.body!) : null;
    const outcome = await withRlsContext(
      barePrisma,
      {
        userId: 'CRON_SERVICE',
        role: 'CRON_SERVICE',
        organizationId: owningOrgId,
      },
      async (tx) => {
        // 1) Dedup via WebhookEvent.externalId unique constraint.
        try {
          await tx.webhookEvent.create({
            data: {
              source: 'WHATSAPP',
              externalId,
              payload: message as object,
              organizationId: owningOrgId,
            },
          });
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === 'P2002') return 'deduped';
          throw e;
        }

        // 2) The lead lookup already ran above - it is what chose the org.
        if (lead) {
          // 3a) Known lead - create the Message row. Text OR media.
          // Use $executeRaw for consistency with the existing text path
          // (avoids the RLS interaction quirk on typed tx.message.create).
          // MEDIA (2026-09-18): store the provider-neutral mediaKey; mediaUrl
          // is left NULL for new rows and derived per request from the key
          // (storage/media-display.ts), so the storage provider is not baked
          // into the row.
          let mediaKey: string | null = null;
          let mediaType: string | null = null;
          let mediaFilename: string | null = null;
          if (mediaInfo !== null) {
            const stored = await this.downloadAndStoreInboundMedia(mediaInfo, owningOrgId);
            if (stored !== null) {
              mediaKey = stored.mediaKey;
              mediaType = stored.mediaType;
              mediaFilename = stored.filename;
            }
          }
          const body = readInboundBody(message, mediaKey !== null);
          const msgId = `wa_msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          await tx.$executeRawUnsafe(
            `INSERT INTO "Message" (id, "organizationId", "leadId", "userId", direction, channel, body, "externalId", "mediaKey", "mediaType", "mediaFilename", "createdAt") VALUES ($1, $2, $3, NULL, 'IN', 'WHATSAPP', $4, $5, $6, $7, $8, NOW())`,
            msgId,
            owningOrgId,
            lead.id,
            body,
            externalId,
            mediaKey,
            mediaType,
            mediaFilename,
          );
          stored = { body, mediaType, filename: mediaFilename };
          return 'message';
        }

        // 3b) Unknown number - upsert WhatsappUnknownContact. We
        // deliberately do NOT auto-create a Lead (per the T-E2b
        // product decision: don't create Leads on unknown inbound).
        // MEDIA (2B): store a generic "(attachment)" body label so the
        // follow-up queue isn't empty for non-text contact messages.
        const ts = message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date();
        // Media is stored with the same provider-neutral key + type + filename
        // shape the known-lead branch uses, so the inbox renders inbound
        // attachments for unknown numbers identically (images inline,
        // documents as a download link). It happens BEFORE the upsert because
        // the stored body depends on whether the download worked.
        let contactMediaKey: string | null = null;
        let contactMediaType: string | null = null;
        let contactMediaFilename: string | null = null;
        if (mediaInfo !== null) {
          const stored = await this.downloadAndStoreInboundMedia(mediaInfo, owningOrgId);
          if (stored !== null) {
            contactMediaKey = stored.mediaKey;
            contactMediaType = stored.mediaType;
            contactMediaFilename = stored.filename;
          }
        }
        const body = readInboundBody(message, contactMediaKey !== null);
        // T-WA-INBOX (2026-09-25): store the message itself, not just counters.
        //
        // Before this, an unknown number's individual messages were DISCARDED -
        // the upsert only bumped lastMessageAt/messageCount and kept
        // firstMessageBody, so a manager could see "5 messages from this
        // number" and nothing else. The WhatsApp inbox needs the actual
        // conversation to read and reply to, so the inbound is persisted as a
        // real Message row (contactId thread; the migration made leadId
        // nullable and added the exactly-one-thread CHECK).
        //
        // The upsert is kept AS WELL: WhatsappUnknownContact.status is what the
        // existing triage queue (PENDING -> CONVERTED/SPAM) keys on, and
        // messageCount/lastMessageAt still drive that list's sorting. This is a
        // superset of the old behaviour, not a replacement.
        //
        // Media is stored the same way as the known-lead branch so the inbox
        // can render inbound attachments for unknown numbers too.
        const contact = await tx.whatsappUnknownContact.upsert({
          where: { phoneE164 },
          create: {
            phoneE164,
            firstMessageAt: ts,
            lastMessageAt: ts,
            firstMessageBody: body,
            // messageCount is NOT set here on purpose: the column defaults to
            // 1 (schema.prisma), which is exactly right for a contact created
            // by its first inbound. The update branch below increments it.
            // T-ORG: first sighting assigns the org (the column is the one
            // intentionally-nullable org column). Without this the contact
            // thread would be org-less and unreachable by every RLS policy
            // that compares organizationId to app.user_org_id.
            organizationId: owningOrgId,
          },
          update: {
            lastMessageAt: ts,
            messageCount: { increment: 1 },
          },
          select: { id: true },
        });

        // Media was downloaded above (the body depends on whether it landed);
        // one placeholder per bound value: the column list has 12 columns, of
        // which userId is NULL and createdAt is NOW(), leaving 9 bound params.
        const contactMsgId = `wa_msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await tx.$executeRawUnsafe(
          `INSERT INTO "Message" (id, "organizationId", "contactId", "userId", direction, channel, body, "externalId", "mediaKey", "mediaType", "mediaFilename", "createdAt") VALUES ($1, $2, $3, NULL, 'IN', 'WHATSAPP', $4, $5, $6, $7, $8, NOW())`,
          contactMsgId,
          owningOrgId,
          contact.id,
          body,
          externalId,
          contactMediaKey,
          contactMediaType,
          contactMediaFilename,
        );
        // A stored history row IS a created message. The old contract counted
        // it 0 because the message was thrown away; keeping that number would
        // under-report every inbound from a new number.
        unknownStored = {
          body,
          mediaType: contactMediaType,
          filename: contactMediaFilename,
        };
        return 'unknown-contact-message';
      },
    );

    // 4) The customer wrote to us. Tell the two people this lead belongs to
    //    (owner, co-owner) in the inbox and on their phones. Outside the
    //    transaction, best-effort: a notification failure must not turn a
    //    delivered message into a webhook error Meta will retry forever.
    // TS cannot see an assignment made inside the callback, so it believes
    // `stored` is still null; the cast states the type without inventing a
    // value. `stored` is only ever set on the branch that returns 'message'.
    const captured = stored as {
      body: string;
      mediaType: string | null;
      filename: string | null;
    } | null;
    if (outcome === 'message' && lead !== null && captured !== null) {
      const target = lead;
      await this.chatNotifier
        ?.notifyInbound({
          organizationId: owningOrgId,
          projectId: target.projectId,
          leadId: target.id,
          leadName: target.name,
          recipientSubs: [target.ownerId, target.coOwnerId],
          body: captured.body,
          // Meta's kind (image/video/audio/document) names the notification;
          // the stored mime type is only the fallback.
          mediaKind: mediaInfo?.type ?? null,
          mimeType: captured.mediaType,
          filename: captured.filename,
        })
        .catch(() => undefined);
    }

    // 5) The customer answered the reminder. Their answer is acted on AFTER the
    //    message transaction, because both arms notify: `emit` opens its own RLS
    //    transaction, and Prisma refuses a nested one on the same client. A
    //    failure here must not fail the webhook either - Meta would retry the
    //    message for days over a notification problem.
    // 4b) An unknown number wrote in (2026-12-08). Nobody owns this thread yet,
    //     so the admins and the owner are told - they are the people who can
    //     convert it, and the only roles the WhatsApp inbox admits.
    // TS cannot see the assignment made inside the callback, same as `captured`
    // above; the cast states the type without inventing a value.
    const unknownCaptured = unknownStored as {
      body: string;
      mediaType: string | null;
      filename: string | null;
    } | null;
    if (outcome === 'unknown-contact-message' && unknownCaptured !== null) {
      await this.chatNotifier
        ?.notifyUnknownContact({
          organizationId: owningOrgId,
          phoneE164,
          body: unknownCaptured.body,
          mediaKind: mediaInfo?.type ?? null,
          mimeType: unknownCaptured.mediaType,
          filename: unknownCaptured.filename,
        })
        .catch(() => undefined);
    }

    if (outcome === 'message' && lead !== null && replyIntent !== null) {
      await this.handleVisitReply({
        organizationId: owningOrgId,
        leadId: lead.id,
        leadName: lead.name,
        intent: replyIntent,
      }).catch((error: unknown) => {
        this.logger.error(
          `[whatsapp] visit reply (${replyIntent}) failed for lead ${lead?.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }

    return outcome;
  }

  /**
   * T-WA-VISIT-REPLY (2026-11-28): act on a customer's one-word answer.
   *
   * WHICH VISIT: the lead's single open future visit. `SiteVisit_one_open_per_lead`
   * is a partial unique index (`WHERE status = 'SCHEDULED'`), so the database
   * already guarantees at most one - the plan's "two open visits, do not guess"
   * branch cannot occur and is not written here. If the index is ever dropped,
   * this still acts on exactly one row rather than inventing an ambiguity.
   *
   * CONFIRM is a stamp, not a lifecycle move: the visit still has to complete,
   * no-show or be rescheduled, so `status` is untouched. RESCHEDULE goes through
   * the lead state machine, which owns the visit status change - writing the
   * visit directly here would be a second copy of the rule.
   */
  private async handleVisitReply(input: {
    organizationId: string;
    leadId: string;
    leadName: string | null;
    intent: VisitReplyIntent;
  }): Promise<void> {
    const now = new Date();
    const visit = await withRlsContext(barePrisma, cronContextFor(input.organizationId), (tx) =>
      tx.siteVisit.findFirst({
        where: { leadId: input.leadId, status: 'SCHEDULED', scheduledFor: { gte: now } },
        orderBy: { scheduledFor: 'asc' },
        // The assignee's email is what the state machine writes into its audit
        // reason; the webhook has no JWT of its own.
        select: { id: true, userId: true, scheduledFor: true, user: { select: { email: true } } },
      }),
    );
    // No open future visit: the reply is still a stored Message (visible in the
    // thread), which is the ordinary "customer writes mid-conversation" case.
    if (visit === null) return;

    const when = formatVisitWhen(visit.scheduledFor);

    if (input.intent === 'CONFIRM') {
      const confirmedAt = new Date();
      const confirmed = await withRlsContext(
        barePrisma,
        cronContextFor(input.organizationId),
        async (tx) => {
          // Conditional so a concurrent writer (staff marking it confirmed by
          // hand) wins exactly once, and a second YES changes nothing.
          const updated = await tx.siteVisit.updateMany({
            where: { id: visit.id, confirmedAt: null, status: 'SCHEDULED' },
            data: { confirmedAt, confirmedVia: 'WHATSAPP' },
          });
          if (updated.count !== 1) return false;
          await tx.auditLog.create({
            data: {
              // No staff member did this, so none is credited with it.
              userId: null,
              organizationId: input.organizationId,
              action: 'visit.confirm',
              entityType: 'SiteVisit',
              entityId: visit.id,
              before: { confirmedAt: null },
              after: { confirmedAt: confirmedAt.toISOString(), confirmedVia: 'WHATSAPP' },
              reason: 'customer replied YES on WhatsApp',
            },
          });
          // The timeline row, in the SAME transaction as the stamp and the audit
          // row, so the three cannot come apart. `userId` null: the customer did
          // this, not a staff member.
          await recordSystemActivity(tx, {
            organizationId: input.organizationId,
            leadId: input.leadId,
            type: 'VISIT',
            body: `Customer confirmed the visit on WhatsApp (visit on ${when}).`,
          });
          return true;
        },
      );
      if (!confirmed) return;

      await this.tellVisitStakeholders(input.organizationId, input, visit.userId, {
        type: 'visit.confirmed',
        title: `${input.leadName ?? 'A customer'} confirmed the visit`,
        body: `The customer replied YES on WhatsApp. Visit on ${when}.`,
      });
      return;
    }

    // RESCHEDULE: the CRM cannot offer new slots over WhatsApp, so this routes
    // the lead to RESCHEDULED and tells the team. The cascade moves the visit.
    const actor: JwtPayload = {
      sub: visit.userId,
      role: 'TELECALLER',
      organizationId: input.organizationId,
      email: visit.user.email,
      // Not a real token: the webhook signs nothing. Fields the state machine
      // never reads are set to a fixed value rather than a plausible-looking one.
      iat: 0,
      exp: 0,
      iss: 'webhook:whatsapp',
    };
    let moved = false;
    if (this.leads === undefined) {
      this.logger.error(
        `[whatsapp] RESCHEDULE from lead ${input.leadId} cannot move the lead: LeadsService is not wired into WebhooksModule`,
      );
    } else {
      try {
        const leads = this.leads;
        await withRlsContext(barePrisma, cronContextFor(input.organizationId), async (tx) => {
          await leads.transitionInTransaction(
            actor,
            {
              leadId: input.leadId,
              toState: 'RESCHEDULED',
              reason: 'Customer replied RESCHEDULE on WhatsApp',
            },
            tx as unknown as PrismaClient,
            // 'skip' is about ATTRIBUTION, not permissions: the transition's own
            // timeline row would name this actor (the visit's assignee) as the
            // person who moved the lead, and the customer did that. The system row
            // written below says what actually happened.
            'skip',
          );
        });
        moved = true;
      } catch (error) {
        // A terminal lead (WON/LOST/RNR) refuses the move, and that is correct.
        // The customer still asked for a new time, so the team is told either
        // way - never throw back at Meta.
        this.logger.warn(
          `[whatsapp] RESCHEDULE could not move lead ${input.leadId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // The request itself goes on the timeline whatever the state machine
    // decided: the customer asked for a new time, and that is the fact a human
    // acts on. Best-effort - a timeline write must never stop the team being
    // told, and never throw back at Meta.
    try {
      await withRlsContext(barePrisma, cronContextFor(input.organizationId), (tx) =>
        recordSystemActivity(tx, {
          organizationId: input.organizationId,
          leadId: input.leadId,
          type: 'VISIT',
          body: moved
            ? `Customer asked to reschedule the visit on ${when} (WhatsApp).`
            : `Customer asked to reschedule the visit on ${when} (WhatsApp). The lead could not be moved automatically - check its state.`,
        }),
      );
    } catch (error) {
      this.logger.error(
        `[whatsapp] reschedule timeline row failed for lead ${input.leadId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    await this.tellVisitStakeholders(input.organizationId, input, visit.userId, {
      type: 'visit.reschedule_requested',
      title: `${input.leadName ?? 'A customer'} asked to reschedule the visit`,
      body: `The customer replied RESCHEDULE on WhatsApp for the visit on ${when}. No one has called them yet.`,
    });
  }

  /** Tell the same people "visit scheduled" reaches; one failure never stops the rest. */
  private async tellVisitStakeholders(
    organizationId: string,
    input: { leadId: string; leadName: string | null },
    assigneeId: string,
    payload: { type: string; title: string; body: string },
  ): Promise<void> {
    if (this.notifications === undefined) return;
    const audience = await resolveVisitStakeholders(barePrisma, {
      organizationId,
      leadId: input.leadId,
      assigneeId,
    });
    const emit = (sub: string) =>
      this.notifications!.emit(sub, {
        ...payload,
        leadId: input.leadId,
        organizationId,
      });
    // Bounded concurrency, same as the reminder cron: an org with many owners
    // must not open one connection per recipient at once.
    for (let i = 0; i < audience.length; i += 4) {
      const results = await Promise.allSettled(audience.slice(i, i + 4).map(emit));
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.error(
            `[whatsapp] visit reply notification failed for lead ${input.leadId}: ${String(result.reason)}`,
          );
        }
      }
    }
  }

  /** Download an inbound media message from Meta + persist via storage.
   *  Returns the stored key + metadata, or null if download/storage failed
   *  (so the webhook still acks and doesn't retry a corrupt event).
   *
   *  Returns the provider-neutral KEY (not a display URL) - the caller stores
   *  it in Message.mediaKey and the display URL is derived per request by
   *  ChatService.displayMediaUrl() (storage/media-display.ts). */
  private async downloadAndStoreInboundMedia(
    media: NonNullable<ReturnType<typeof extractMedia>>,
    organizationId: string,
  ): Promise<{ mediaKey: string; mediaType: string; filename: string } | null> {
    if (this.whatsapp === undefined || this.storage === undefined) return null;
    try {
      const file = await this.whatsapp.downloadMedia(media.mediaId);
      if (file === null) {
        this.logger.warn(`[whatsapp] inbound media download failed id=${media.mediaId}`);
        return null;
      }
      const stored = await this.storage.save(file.buffer, {
        organizationId,
        mimeType: file.mimeType,
        filename: media.filename ?? file.filename,
      });
      return {
        mediaKey: stored.key,
        mediaType: file.mimeType,
        filename: media.filename ?? file.filename,
      };
    } catch (err) {
      this.logger.warn(
        `[whatsapp] inbound media store failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  // ── Facebook Lead Ads (Leadgen) ────────────────────────────────────
  // Same shape as the WhatsApp handshake: Meta verifies the callback URL with
  // GET ?hub.mode=subscribe&hub.verify_token=X&hub.challenge=Y and expects the
  // challenge echoed. The verify token may be its own (FB_LEADGEN_VERIFY_TOKEN)
  // or shared with WhatsApp (WA_WEBHOOK_VERIFY_TOKEN).
  @Public()
  @Get('facebook')
  verifyFacebook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ): string {
    const expected =
      process.env['FB_LEADGEN_VERIFY_TOKEN'] ?? process.env['WA_WEBHOOK_VERIFY_TOKEN'];
    if (mode === 'subscribe' && expected && token === expected && challenge) {
      return challenge;
    }
    throw new Error(
      'Facebook leadgen webhook verification failed: hub.mode/hub.verify_token mismatch ' +
        'or FB_LEADGEN_VERIFY_TOKEN / WA_WEBHOOK_VERIFY_TOKEN unset',
    );
  }

  // POST inbound. Each `leadgen` change is one buyer who submitted an instant
  // form. Successes and permanent rejections are recorded (deduped) and acked
  // with 200. A transient failure (Graph hiccup, create 5xx) throws 503 so Meta
  // re-delivers the batch; dedup on leadgen_id means the already-created leads
  // in that batch are skipped on the retry.
  @Public()
  @Post('facebook')
  async facebookInbound(@Body() body: PageEnvelope): Promise<FacebookInboundResult> {
    const summary: FacebookInboundResult = {
      created: 0,
      duplicate: 0,
      rejected: 0,
      ignored: 0,
      retrying: false,
    };

    if (body?.object !== 'page' || !Array.isArray(body.entry)) {
      this.logger.warn(`Facebook inbound: not a page event (object=${body?.object})`);
      return summary;
    }

    if (this.metaLeadgen === undefined) {
      this.logger.error('Facebook inbound: MetaLeadgenService is not wired into WebhooksModule');
      return summary;
    }

    for (const entry of body.entry) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'leadgen' || !change.value) continue;
        // page_id rides on the entry; keep the value's own page_id when present.
        const value = { ...change.value, page_id: change.value.page_id ?? entry.id };
        try {
          const outcome = await this.metaLeadgen.handle(value);
          switch (outcome.status) {
            case 'created':
              summary.created += 1;
              break;
            case 'duplicate':
              summary.duplicate += 1;
              break;
            case 'rejected':
              summary.rejected += 1;
              break;
            case 'ignored':
              summary.ignored += 1;
              break;
            case 'retry':
              summary.retrying = true;
              break;
          }
        } catch (error) {
          summary.retrying = true;
          this.logger.error(
            `Facebook leadgen change failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    if (summary.retrying) {
      throw new ServiceUnavailableException(
        'One or more leadgen events failed transiently; Meta should re-deliver.',
      );
    }
    return summary;
  }

  // FreJun signs with its own scheme (base64 HMAC over method + the registered
  // callback URL + the raw body), not Meta's X-Hub-Signature-256, so this route
  // opts out of the class-level WhatsApp guard and takes FrejunSignatureGuard
  // instead. Without the opt-out every FreJun delivery was rejected 401 before
  // the handler ran.
  //
  // Ingest order matters: the WebhookEvent row is written BEFORE the Call is
  // touched, keyed on `{call_id}:{event}:{status}`, so a re-delivery returns 200
  // without a second state transition. An unrecognised payload, or one whose
  // virtual number matches no organisation, is accepted and logged rather than
  // rejected - FreJun retries a non-2xx forever, and a retry storm looks like an
  // outage while telling us nothing new.
  @Public()
  @SkipWaSignatureCheck()
  @UseGuards(FrejunSignatureGuard)
  @Post('frejun')
  async frejunInbound(@Body() body: unknown): Promise<{ ok: true; duplicate?: true }> {
    if (this.callEvents === undefined || this.telephony === undefined) {
      throw new ServiceUnavailableException('Telephony is not wired in this process');
    }

    const parsed = this.telephony.parseEvent(body);
    if (parsed === null) {
      this.logger.warn('FreJun webhook: unrecognised payload accepted and ignored');
      return { ok: true };
    }

    const organizationId = await this.resolveTelephonyOrg(parsed.virtualNumber);
    if (organizationId === null) {
      // Print the number we could not match. A delivery dropped because FreJun
      // spells the DID differently - or sends a number that is not the DID at
      // all - is invisible otherwise, and "unknown virtual number" with no value
      // cost an hour of guessing at spellings before this line carried it.
      this.logger.warn(
        `FreJun webhook for an unknown virtual number (${parsed.eventName}, ` +
          `virtual_number=${parsed.virtualNumber === null ? 'absent' : `'${parsed.virtualNumber}'`}); ignored`,
      );
      return { ok: true };
    }

    const externalId = [
      parsed.providerCallId ?? parsed.transactionId ?? 'unknown-call',
      parsed.eventName,
      parsed.rawStatus ?? '',
    ].join(':');

    const seen = await withRlsContext(barePrisma, cronContextFor(organizationId), (tx) =>
      tx.webhookEvent.findUnique({ where: { externalId }, select: { id: true } }),
    );
    if (seen !== null) return { ok: true, duplicate: true };

    // The dedup row needs the same tenant context as the read: WebhookEvent is
    // row-level secured with a CRON_SERVICE policy, and the handler has no actor,
    // so a bare create is rejected by the policy (or, worse, silently inserted
    // once the table is only ENABLE-secured for its owner). The cron service
    // context is the one this table documents for exactly this caller.
    await withRlsContext(barePrisma, cronContextFor(organizationId), (tx) =>
      tx.webhookEvent.create({
        data: {
          source: 'FREJUN',
          organizationId,
          externalId,
          payload: body as object,
        },
      }),
    );

    const applied = await this.callEvents.apply(organizationId, parsed);
    if (applied !== null) {
      await this.alertMissedCall(organizationId, applied);
      await this.alertIncomingCall(organizationId, applied);
    }
    return { ok: true };
  }

  /**
   * Tell the lead's assignee a customer is ringing right now (T-SEAT-LOCK,
   * 2026-12-12).
   *
   * WHY ONLY ON THE RING TRANSITION: providers re-send status, and a second
   * alert for a call already announced is a bell that cries wolf.
   *
   * WHY IT IS SUPPRESSED WHEN THE LINE IS TAKEN: one FreJun seat carries one
   * browser call. If a colleague is mid-call, this ring cannot become a
   * conversation, so an alert would promise something the account cannot do. The
   * call still exists, and if it goes unanswered the missed-call alert reaches
   * the same person a moment later.
   */
  private async alertIncomingCall(
    organizationId: string,
    applied: AppliedCallEvent,
  ): Promise<void> {
    if (this.notifications === undefined) return;
    if (applied.direction !== 'INBOUND' || !applied.becameRinging) return;

    const owner = applied.assigneeId === '' ? applied.userId : applied.assigneeId;
    if (owner === null || owner === '') {
      this.logger.warn(`Incoming call ${applied.callId} has no owner to alert`);
      return;
    }

    try {
      const { lineTaken, dutyUserId } = await withRlsContext(
        barePrisma,
        cronContextFor(organizationId),
        async (tx) => {
          const other = await tx.call.findFirst({
            where: {
              organizationId,
              id: { not: applied.callId },
              status: { in: [...LIVE_CALL_STATUSES] },
              startedAt: { gte: new Date(Date.now() - SEAT_CALL_MAX_AGE_MS) },
            },
            select: { id: true },
          });
          const org = await tx.organization.findUnique({
            where: { id: organizationId },
            select: { telephonyDutyUserId: true },
          });
          return { lineTaken: other !== null, dutyUserId: org?.telephonyDutyUserId ?? null };
        },
      );
      if (lineTaken) {
        this.logger.log(
          `Incoming call ${applied.callId} not announced: the shared line is already in use`,
        );
        return;
      }

      // ONE RING, TWO PEOPLE (2026-12-14). The alert used to reach the lead's
      // owner only, which is the wrong single recipient when the account is
      // shared: with two telecallers logged in, both browsers ring, but only the
      // owner's screen said who was calling. The person deliberately marked on
      // duty is the one actually expected to pick up, so they are told too.
      // Set-deduped: when the duty holder IS the lead's owner they get one
      // notification, not two rows for the same ring.
      const recipients = Array.from(
        new Set(
          [owner, dutyUserId].filter((id): id is string => typeof id === 'string' && id !== ''),
        ),
      );

      for (const recipient of recipients) {
        await this.notifications.emit(recipient, {
          type: 'call.incoming' satisfies CallNotificationType,
          title: 'Incoming call',
          body: 'A customer is calling your number now. Open the lead and answer in the FreJun dialler.',
          leadId: applied.leadId,
          organizationId,
        });
      }
    } catch (error) {
      this.logger.warn(
        `Incoming-call notification for ${applied.callId} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * A customer rang and nobody picked up, so the lead's owner is the only person
   * with a claim on the call. Everything else about the delivery already
   * succeeded, so a notification failure is logged and swallowed: a non-2xx here
   * makes FreJun re-send an event we have already applied, and the retry storm
   * buries the deliveries that do matter.
   */
  private async alertMissedCall(organizationId: string, applied: AppliedCallEvent): Promise<void> {
    if (this.notifications === undefined) return;
    if (applied.direction !== 'INBOUND' || !applied.becameMissed) return;

    const recipient = applied.assigneeId === '' ? applied.userId : applied.assigneeId;
    if (recipient === null || recipient === '') {
      this.logger.warn(`Missed inbound call ${applied.callId} has no owner to alert`);
      return;
    }

    try {
      await this.notifications.emit(recipient, {
        type: 'call.missed',
        title: 'Missed call',
        body: 'A customer called your number and the call went unanswered.',
        leadId: applied.leadId,
        organizationId,
      });
    } catch (error) {
      this.logger.warn(
        `Missed-call notification for ${applied.callId} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Which organisation owns the DID this delivery names. The webhook arrives with
   * no tenant context, so the number is the only link we trust; a payload that
   * matches zero or several organisations is not applied to any of them.
   */
  private async resolveTelephonyOrg(virtualNumber: string | null): Promise<string | null> {
    if (virtualNumber === null) return null;
    // Organization is FORCE ROW LEVEL SECURITY, so a bare findMany without a
    // tenant context reads zero rows and every delivery looks like an unknown
    // number whatever the payload says. The lookup was not comparing strings,
    // it was reading nothing. Ask each tenant the way the crons do - inside
    // that tenant's own context - and take the organisation whose DID it is.
    const organizationIds = await listOrganizationIds(barePrisma);
    const matches: string[] = [];
    for (const organizationId of organizationIds) {
      const found = await withRlsContext(barePrisma, cronContextFor(organizationId), (tx) =>
        tx.organization.findFirst({
          where: { telephonyDid: virtualNumber },
          select: { id: true },
        }),
      );
      if (found !== null) {
        matches.push(found.id);
        if (matches.length > 1) break;
      }
    }
    if (matches.length > 1) {
      this.logger.error(
        `DID ${virtualNumber} is configured on more than one organisation; refusing to guess`,
      );
      return null;
    }
    return matches[0] ?? null;
  }
}

// ── helpers ─────────────────────────────────────────────────────────

/** Extract supported inbound media (image/video/audio/document) from a Meta
 *  message. Returns null when the message isn't a media type we handle. */
function extractMedia(message: {
  type?: string;
  image?: { id?: string };
  video?: { id?: string };
  audio?: { id?: string };
  document?: { id?: string; filename?: string };
  sticker?: { id?: string };
}): { type: string; mediaId: string; filename?: string } | null {
  if (message.type === 'image' && typeof message.image?.id === 'string') {
    return { type: 'image', mediaId: message.image.id };
  }
  if (message.type === 'video' && typeof message.video?.id === 'string') {
    return { type: 'video', mediaId: message.video.id };
  }
  if (message.type === 'audio' && typeof message.audio?.id === 'string') {
    return { type: 'audio', mediaId: message.audio.id };
  }
  if (message.type === 'document' && typeof message.document?.id === 'string') {
    return { type: 'document', mediaId: message.document.id, filename: message.document.filename };
  }
  // A sticker is an image with no words. Meta sends it as its own type with a
  // media id like any photo, so it is fetched and shown rather than stored as an
  // empty bubble (2026-12-14).
  if (message.type === 'sticker' && typeof message.sticker?.id === 'string') {
    return { type: 'image', mediaId: message.sticker.id, filename: 'sticker.webp' };
  }
  return null;
}

/**
 * Meta sends `timestamp` as epoch SECONDS, in a string. Falls back to now for
 * anything unparseable: a read stamped with the wrong time is worse than one
 * stamped with our processing time, and either beats no stamp at all.
 */
function metaTimestampToDate(raw: string | number | undefined): Date {
  const seconds = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return new Date();
  return new Date(seconds * 1000);
}

/**
 * Map Meta's status string to our `OutboundStatus` enum. Returns
 * null for unknown statuses (caller logs and ignores).
 *
 *   Meta:    sent      → ours: SENT
 *   Meta:    delivered → ours: DELIVERED
 *   Meta:    read      → ours: READ
 *   Meta:    failed    → ours: FAILED
 */
function mapMetaStatus(meta: string): 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | null {
  switch (meta) {
    case 'sent':
      return 'SENT';
    case 'delivered':
      return 'DELIVERED';
    case 'read':
      return 'READ';
    case 'failed':
      return 'FAILED';
    default:
      return null;
  }
}
