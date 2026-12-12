// Inbound call → Lead (2026-12-12).
//
// WHAT WAS WRONG: an inbound call from a number the CRM had never seen was
// logged and dropped. The Call row was never written, so a customer who rang
// the business simply did not exist: nothing in the lead list, no owner, no
// record of the conversation, and the recording of it archived against a call
// nobody could open. The first real inbound call proved it - four webhook
// deliveries, zero rows.
//
// This closes the gap the same way the WhatsApp inbound path does (see
// WhatsAppInboundLeadService): the number becomes a real Lead through
// PublicLeadsService, which owns project resolution, source normalisation, the
// manager-assignment engine and the duplicate-phone rule. The call is then
// attached to that lead, so it shows in the lead's call history and inherits an
// owner who can call back.
//
// It does NOT decide the name. Chat-born leads are called "New User" by the
// owner's instruction; a caller is no different, and the number is the fact we
// actually have, so it goes in the notes where a rep reads it.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { withRlsContext } from '@shadhil/database';

import { cronContextFor } from '../common/cron-orgs';
import { PrismaService } from '../prisma/prisma.module';
import { PublicLeadsService } from '../public-leads/public-leads.service';

/** Name every lead created from an inbound call is given. */
export const INBOUND_CALL_LEAD_NAME = 'New User';

@Injectable()
export class InboundCallLeadService {
  private readonly logger = new Logger(InboundCallLeadService.name);

  constructor(
    @Inject(PublicLeadsService) private readonly publicLeads: PublicLeadsService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  /**
   * Which project a call-born lead belongs to.
   *
   * `Lead.projectId` is NOT NULL and a phone call carries no project, so this
   * must be configured rather than guessed. `CALL_INBOUND_PROJECT_SLUG` is the
   * specific answer; `WA_INBOUND_PROJECT_SLUG` is the sensible fallback because
   * chat and phone enquiries arrive in the same place in practice. An unset
   * value is reported as the configuration fault it is, never papered over by
   * picking the oldest project.
   */
  private resolveProjectSlug(): string | undefined {
    const configured = (
      process.env['CALL_INBOUND_PROJECT_SLUG'] ??
      process.env['WA_INBOUND_PROJECT_SLUG'] ??
      ''
    ).trim();
    return configured.length > 0 ? configured : undefined;
  }

  /**
   * Create the lead for a caller who has none, or hand back the lead that
   * already holds the phone (PublicLeadsService returns it instead of failing
   * on a duplicate).
   *
   * Returns null when the lead could not be created. Null is a normal outcome:
   * the webhook still keeps the payload in WebhookEvent, so the worst case is
   * the old behaviour rather than a lost call.
   */
  async ensureLead(input: {
    organizationId: string;
    phoneE164: string;
    callerNumber: string | null;
  }): Promise<string | null> {
    // PublicLeadsService resolves the org from a SLUG, and we arrive holding an
    // id, so translate. Organization is FORCE RLS, hence the cron context.
    const org = await withRlsContext(
      this.prisma.$client,
      cronContextFor(input.organizationId),
      (tx) =>
        tx.organization.findUnique({ where: { id: input.organizationId }, select: { slug: true } }),
    );
    if (org === null) {
      this.logger.error(`[telephony] inbound-call lead: org ${input.organizationId} not found`);
      return null;
    }

    const number = input.callerNumber ?? input.phoneE164;
    try {
      const created = await this.publicLeads.createLead({
        orgSlug: org.slug,
        projectSlug: this.resolveProjectSlug(),
        fullName: INBOUND_CALL_LEAD_NAME,
        phone: input.phoneE164,
        source: 'PHONE_CALL',
        message: `Rang the business on ${number} and was not a lead yet.`,
      });
      this.logger.log(
        `[telephony] inbound-call lead ensured id=${created.id} phone=${input.phoneE164}`,
      );
      return created.id;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const fix = /No project for this lead|does not resolve to a project/.test(detail)
        ? ' - set CALL_INBOUND_PROJECT_SLUG (or WA_INBOUND_PROJECT_SLUG) in the deployment env'
        : '';
      this.logger.error(
        `[telephony] inbound-call lead create FAILED phone=${input.phoneE164}: ${detail}${fix}`,
      );
      return null;
    }
  }
}
