// WhatsApp inbound → Lead (2026-12-10).
//
// A WhatsApp message from a number the CRM has never seen used to be filed as a
// `WhatsappUnknownContact`: a triage row with no owner, no team and no project,
// which only an admin could see. The people who actually answer WhatsApp could
// not see it at all, and the customer waited for a reply nobody was told about.
//
// This service closes that gap by creating a real Lead through the SAME path a
// landing enquiry and a Meta lead-ad submission take. Three things come free
// with that path and would each be a second copy of the rules if reimplemented
// here: the destination project resolution, the manager-assignment engine
// (source rule, then team rotation, then owner round-robin inside the team), and
// the duplicate phone rule that hands back the existing lead instead of failing.
//
// It deliberately does NOT decide the name: the owner asked for every chat-born
// lead to be called `New User`, and the sender's own WhatsApp profile name is
// kept in the notes instead, where the rep can read it without the CRM
// pretending to know who the person is.
import { Inject, Injectable, Logger } from '@nestjs/common';

import { PublicLeadsService } from '../public-leads/public-leads.service';

/** Name every lead created from an inbound chat is given. */
export const WHATSAPP_INBOUND_LEAD_NAME = 'New User';

@Injectable()
export class WhatsAppInboundLeadService {
  private readonly logger = new Logger(WhatsAppInboundLeadService.name);

  constructor(@Inject(PublicLeadsService) private readonly publicLeads: PublicLeadsService) {}

  /**
   * Which project a chat-born lead belongs to.
   *
   * Meta sends no project, and `Lead.projectId` is NOT NULL, so this must be
   * configured rather than guessed: `WA_INBOUND_PROJECT_SLUG` names it outright,
   * otherwise `LEADS_FALLBACK_PROJECT_ID` (the one the landing form uses)
   * supplies it inside PublicLeadsService. Choosing a project here by "oldest"
   * or "any" would route a customer's conversation into a project nobody picked,
   * so an unset configuration is reported as the configuration fault it is - see
   * the catch below.
   */
  private resolveProjectSlug(): string | undefined {
    const configured = (process.env['WA_INBOUND_PROJECT_SLUG'] ?? '').trim();
    return configured.length > 0 ? configured : undefined;
  }

  /**
   * Create the lead for a number that has none, or hand back the lead that
   * already holds the phone.
   *
   * Returns the lead id, or null when the lead could not be created. Null is a
   * normal outcome, not an error the caller must throw on: the webhook keeps the
   * customer's message either way (it falls back to the triage contact), and
   * Meta must never see a non-200 for a message it will only retry for days.
   */
  async ensureLead(input: {
    phoneE164: string;
    profileName?: string | null;
  }): Promise<string | null> {
    const profile = (input.profileName ?? '').trim();
    // The rep's only clue to who this is. Kept factual: it is what the sender set
    // on their own WhatsApp profile, which may be a shop name or a single letter,
    // so it is not treated as the lead's name.
    const notes =
      profile.length > 0 ? `WhatsApp profile name: ${profile} (from their WhatsApp account)` : '';

    try {
      const created = await this.publicLeads.createLead({
        fullName: WHATSAPP_INBOUND_LEAD_NAME,
        phone: input.phoneE164,
        source: 'WHATSAPP',
        projectSlug: this.resolveProjectSlug(),
        message: notes.length > 0 ? notes : undefined,
      });
      this.logger.log(`[whatsapp] inbound lead ensured id=${created.id} phone=${input.phoneE164}`);
      return created.id;
    } catch (error) {
      // A failed create must not swallow the message: the webhook falls back to
      // the triage contact, which is exactly what it did before this feature, so
      // the worst case is the old behaviour rather than a lost customer.
      //
      // The unset-project case names the fix, because it is the one failure that
      // would leave this feature silently doing nothing: production carried
      // neither WA_INBOUND_PROJECT_SLUG nor LEADS_FALLBACK_PROJECT_ID on
      // 2026-12-10, and this log line is the only symptom it would have.
      const detail = error instanceof Error ? error.message : String(error);
      const fix = /No project for this lead|does not resolve to a project/.test(detail)
        ? ' - set WA_INBOUND_PROJECT_SLUG (or LEADS_FALLBACK_PROJECT_ID) in the deployment env'
        : '';
      this.logger.error(
        `[whatsapp] inbound lead create FAILED phone=${input.phoneE164}: ${detail}${fix}`,
      );
      return null;
    }
  }
}
