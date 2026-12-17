// Public leads - service layer.
//
// POST /api/public/leads maps a landing-page EnquiryInput to a real CRM
// Lead and creates it via LeadsService.create():
//
//   - source is NORMALISED, never trusted raw. The caller may send any channel
//     ('facebook', 'ig', 'housing.com', 'instagram', ...) and the server maps it
//     onto the closed vocabulary in @shadhil/api-types (T-LEAD-SOURCES). That
//     matters because the manager-assignment engine matches `rule.source ===
//     lead.source` EXACTLY: two spellings of one channel split the routing
//     rules and the leads land on the wrong team. An unrecognised channel
//     becomes OTHER rather than rejecting the enquiry; an absent one stays
//     LANDING, which is what the landing page has always sent.
//   - The lead runs as a synthetic ADMIN actor (sub = the resolved owner).
//     This reuses the existing ADMIN lead-create path without new RLS
//     policies; ADMIN is not a real JWT we mint, it is only used to satisfy
//     the RLS context for this one create call.
//   - Ownership (2026-09-12): the landing page may send an `ownerId` to
//     override engine assignment. When present AND valid (a real staff user
//     in the resolved org/team) it becomes the lead's owner; when absent or
//     invalid it falls through to the manager-assignment engine (rule ->
//     team default -> LEADS_FALLBACK_OWNER_ID). This keeps a caller-supplied
//     owner from dumping leads onto arbitrary/spammy staff.
//   - Org + project targeting (2026-09-12): the landing page sends SLUGS
//     (`orgSlug`, `projectSlug`); the service resolves them -> cuid ids
//     server-side. Omitted slugs fall back to PUBLIC_ORG_ID and
//     LEADS_FALLBACK_PROJECT_ID env vars.
//
// The landing page keeps Google Sheets as its primary record (delivery
// status tracking); the CRM Lead is an ADDITIONAL write, best-effort and
// non-throwing on the landing side (mirror pattern). This endpoint is that
// write.

import { BadRequestException, ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import type { JwtPayload } from '@shadhil/auth';
import { withRlsContext, type PrismaClient } from '@shadhil/database';
import {
  CreateLeadDtoSchema,
  leadPhoneColumns,
  normalizeLeadSource,
  toPhoneInput,
} from '@shadhil/api-types';

import { canTransition } from '../leads/leads.state-machine';
import { LeadsService } from '../leads/leads.service';
import { LeadFactsService } from '../leads/lead-facts.service';
import { PrismaService } from '../prisma/prisma.module';
import { parseServiceBody } from '../common/parse-service-body';

import type { PublicCreateLeadDto, PublicCreateLeadResult } from '@shadhil/api-types';

// Service-account RLS context for the public-leads slug lookups. All of
// Organization / Project (and Lead) are FORCE ROW LEVEL SECURITY; reading
// them through the BARE client with no app.user_org_id set returns zero
// rows (NULL org => fail-closed). We use the CRON_SERVICE + 'cron-service'
// sentinel the webhook/cron paths already use: it's an org-scoped bypass
// (org must still equal app.user_org_id), and matches the documented
// service-account impersonation guard.
const SERVICE_CTX = {
  userId: 'cron-service',
  role: 'CRON_SERVICE' as const,
  organizationId: '',
};

@Injectable()
export class PublicLeadsService {
  private readonly logger = new Logger(PublicLeadsService.name);

  constructor(
    @Inject(LeadsService) private readonly leadsService: LeadsService,
    @Inject(LeadFactsService) private readonly leadFacts: LeadFactsService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  /** Read-only RLS context for resolving org/project slugs. */
  private get client(): PrismaClient {
    return this.prisma.$client;
  }

  /**
   * Create a Lead from a landing enquiry. Returns the new lead id + state.
   */
  async createLead(dto: PublicCreateLeadDto): Promise<PublicCreateLeadResult> {
    // Resolve the org: prefer the landing-supplied slug, else PUBLIC_ORG_ID.
    const orgId = await this.resolveOrgId(dto.orgSlug);
    // Resolve the project: prefer the landing-supplied slug, else the
    // configured fallback project. `Lead.projectId` is NOT NULL
    // (T-LEAD-PROJECT-REQUIRED) and resolveProjectId() is typed
    // `Promise<string>` - it throws on every failure branch rather than
    // returning null - so this is always a real project id.
    const projectId = await this.resolveProjectId(dto.projectSlug, orgId);

    // Validate an optional caller-supplied owner against the resolved org.
    // When valid it overrides the engine; when invalid we ignore it and let
    // the engine assign (never trust an arbitrary staff id blind).
    const forcedOwnerId = await this.validateOwner(dto.ownerId ?? '', orgId);
    if (forcedOwnerId !== null) {
      this.logger.log(`[public-leads] ownerOverride org=${orgId} owner=${forcedOwnerId}`);
    }

    // Who the create is attributed to (RLS identity + audit row). The configured
    // fallback owner is the tenant's choice, but an env var cannot be trusted to
    // outlive a reseed: on 2026-11-19 production still carried an id from another
    // database, and because the audit row's userId is a foreign key the landing
    // form answered 400 INVALID_REFERENCE for every submission. The global phone
    // index used to fail first, which is why nobody had seen it.
    const fallbackOwnerId = await this.resolveActorUserId(orgId);

    const notes = [dto.requirement, dto.message]
      .map((s) => (s && s.trim() ? s.trim() : null))
      .filter(Boolean)
      .join('\n');

    const createDto = parseServiceBody(
      CreateLeadDtoSchema,
      {
        name: dto.fullName,
        phone: dto.phone,
        // The country the visitor typed under. Without it the re-parse below
        // falls back to the Indian rule and a US enquiry lands as an Indian
        // number - the defect this whole change exists for.
        phoneCountry: dto.phoneCountry,
        // T-LEAD-FACTS (2026-11-05): the address is deliberately NOT written
        // here. It goes through the fact ledger in the same transaction below,
        // so the lead carries the provenance of the address that created it.
        // `email` stays undefined on the create DTO, which is also what lets the
        // ledger fill the blank rather than refuse to overwrite itself.
        // T-LEAD-SOURCES (2026-11-05): the caller's channel, normalised onto the
        // closed vocabulary the manager-assignment rules match EXACTLY
        // (`rule.source === lead.source`). 'facebook', 'ig', 'housing.com' and
        // the canonical tokens all land on one value; an unrecognised channel
        // becomes OTHER rather than losing the lead.
        source: normalizeLeadSource(dto.source),
        projectId,
        notes: notes || undefined,
        // 2026-12-10: the ad form's budget answer, carried as its own column.
        budget: dto.budget ?? undefined,
        // Validated owner override threaded into the DTO. The lead service
        // bypasses the engine only when this is present (internal field).
        assignedOwnerId: forcedOwnerId ?? undefined,
      },
      'lead',
    );

    // Synthetic ADMIN actor. teamId:null makes _createWithClient resolve the
    // DEFAULT (oldest) team, as it does for a real teamless admin. sub is
    // set to the forced owner (when present) so RLS + audit attribute the
    // create correctly; otherwise fall back to the configured destination
    // owner.
    const actor: JwtPayload = {
      sub: forcedOwnerId ?? fallbackOwnerId,
      role: 'ADMIN',
      organizationId: orgId,
      email: 'landing@shadhilbuilders.in',
      // iat/exp/iss are unused by create(); fill with inert values so the
      // payload satisfies the JwtPayload shape.
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
      iss: 'shadhil-crm',
    };

    let lead: Awaited<ReturnType<LeadsService['createInTransaction']>>;
    try {
      lead = await withRlsContext(
        this.client,
        { userId: actor.sub, role: 'ADMIN', organizationId: orgId },
        async (tx) => {
          const client = tx as unknown as PrismaClient;

          const created = await this.leadsService.createInTransaction(actor, createDto, client);

          const email = (dto.email ?? '').trim();
          if (email !== '') {
            const recorded = await this.leadFacts.recordInTransaction(
              actor,
              created.id,
              {
                field: 'email',
                value: email,
                evidence: [
                  {
                    kind: 'enquiry.form-email',
                    // T-LEAD-SOURCES (2026-11-05): channel-agnostic wording. The
                    // same endpoint takes a landing enquiry, a Meta lead-form
                    // post and a portal enquiry, and the rep reads this sentence
                    // on the lead page. Naming a channel here would be wrong for
                    // the others.
                    detail: 'the enquiry carried this address',
                  },
                ],
                method: 'public-enquiry',
              },
              client,
            );

            // A form address on a blank field is VERIFIED, so a refusal here
            // would be a bug, not a policy decision. Log it loudly: the lead is
            // still created, and the landing page keeps Sheets as its primary
            // record, so the address is recoverable rather than lost.
            if (!recorded.applied) {
              this.logger.error(
                `[public-leads] email fact NOT applied lead=${created.id} band=${recorded.band ?? 'none'} reason=${recorded.reason ?? 'unknown'}`,
              );
            }
          }

          return created;
        },
      );
    } catch (error) {
      // 2026-11-19: a repeat enquiry is a normal event for a builder, not an
      // error. Before this, a known mobile made this endpoint answer 409
      // DUPLICATE_VALUE ("A record with these values already exists") and the
      // landing page logged a failed mirror. The second enquiry is now appended
      // to the lead that already holds the number and the caller is told it
      // succeeded.
      //
      // T-PHONE-PER-ORG (same day): the unique index is (organizationId, phone),
      // so this branch only fires for a number that is already a lead in THIS
      // org. A number held by another workspace is no longer a conflict at all -
      // the insert simply succeeds.
      const handled = await this.appendRepeatEnquiry(actor, dto, orgId, projectId, notes, error);
      if (handled !== null) return handled;
      throw error;
    }

    this.logger.log(
      `[public-leads] created lead=${lead.id} owner=${lead.ownerId} source=${createDto.source} org=${orgId} project=${projectId ?? 'null'}`,
    );
    return { ok: true, id: lead.id, state: lead.state };
  }

  /**
   * The user id a public lead is attributed to.
   *
   * Order: the configured LEADS_FALLBACK_OWNER_ID when it is a live user in THIS
   * org, else the org OWNER, else the oldest admin. A configured id that does
   * not resolve is a warning, not a fatal error: refusing the enquiry because an
   * env var points at a deleted account loses a real customer over a config
   * detail, and `AuditLog.userId` is a foreign key, so the alternative is the
   * opaque 400 this used to produce.
   */
  private async resolveActorUserId(orgId: string): Promise<string> {
    const configured = (process.env['LEADS_FALLBACK_OWNER_ID'] ?? '').trim();
    const pick = async (role: 'OWNER' | 'ADMIN'): Promise<string | null> =>
      withRlsContext(
        this.client,
        { userId: 'cron-service', role: 'ADMIN', organizationId: orgId },
        async (tx) => {
          const user = await (tx as unknown as PrismaClient).user.findFirst({
            where: { organizationId: orgId, deletedAt: null, role },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
          return user?.id ?? null;
        },
      );

    if (configured !== '') {
      const live = await withRlsContext(
        this.client,
        { userId: 'cron-service', role: 'ADMIN', organizationId: orgId },
        async (tx) => {
          const user = await (tx as unknown as PrismaClient).user.findFirst({
            where: { id: configured, organizationId: orgId, deletedAt: null },
            select: { id: true },
          });
          return user?.id ?? null;
        },
      );
      if (live !== null) return live;
      this.logger.warn(
        `[public-leads] LEADS_FALLBACK_OWNER_ID=${configured} is not a live user in org ${orgId}; ` +
          'attributing the enquiry to the org owner instead. Fix the env var.',
      );
    }

    const owner = (await pick('OWNER')) ?? (await pick('ADMIN'));
    if (owner === null) {
      throw new BadRequestException(
        'This workspace has no owner or admin to attribute a landing lead to. ' +
          'Set LEADS_FALLBACK_OWNER_ID to a live user in the workspace.',
      );
    }
    return owner;
  }

  /**
   * Turn a duplicate-phone create into a repeat enquiry on the existing lead.
   *
   * Returns `null` when the failure is not a unique violation, so the caller
   * rethrows the original error untouched. When the number belongs to a lead in
   * ANOTHER workspace, RLS hides that row from this org-scoped lookup, so we
   * cannot attach to it and say so plainly instead of writing a lead that the
   * next insert would reject again.
   */
  private async appendRepeatEnquiry(
    actor: JwtPayload,
    dto: PublicCreateLeadDto,
    orgId: string,
    projectId: string,
    notes: string,
    error: unknown,
  ): Promise<PublicCreateLeadResult | null> {
    if ((error as { code?: string } | null)?.code !== 'P2002') return null;

    // 2026-11-22: same parse as create, so a repeat enquiry keys on the same
    // canonical value the lead was stored with. Deriving this with its own
    // normalizer is how a foreign repeat enquiry used to miss its lead and
    // create a duplicate.
    const { phone, phoneE164 } = leadPhoneColumns(toPhoneInput(dto.phone, dto.phoneCountry));
    const existing = await withRlsContext(
      this.client,
      { userId: actor.sub, role: 'ADMIN', organizationId: orgId },
      (tx) =>
        (tx as unknown as PrismaClient).lead.findFirst({
          // Identity is per project: the same buyer enquiring about two
          // projects is two leads, and the repeat enquiry must match the one
          // in THIS project.
          where: { organizationId: orgId, projectId, OR: [{ phoneE164 }, { phone }] },
          select: { id: true, state: true },
        }),
    );

    if (existing === null) {
      throw new ConflictException(
        'This mobile number already belongs to a lead outside this workspace, ' +
          'so the enquiry was not stored. Use a different number or clear the ' +
          'existing lead in the workspace that holds it.',
      );
    }

    const body = ['Repeat website enquiry - same mobile as this lead.', notes]
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .join('\n\n');

    await withRlsContext(
      this.client,
      { userId: actor.sub, role: 'ADMIN', organizationId: orgId },
      (tx) =>
        (tx as unknown as PrismaClient).activity.create({
          data: {
            leadId: existing.id,
            organizationId: orgId,
            userId: actor.sub,
            type: 'NOTE',
            body,
          },
        }),
    );

    // A repeat enquiry on a lead someone marked as SPAM is the one case where the
    // verdict was wrong: the number is talking to us again. Reopen it to NEW, so it
    // comes back into the work queue and the overdue clock, instead of the message
    // landing on a terminal row nobody is watching.
    //
    // This matters because the duplicate phone rule is what makes marking spam
    // survivable: without the reopen, a promo number that turns out to be a buyer
    // would be silent for good (the lead is out of every queue and the inbound path
    // keeps attaching to it).
    const reopened =
      existing.state === 'SPAM' ? await this.reopenSpamLead(actor, existing.id, orgId) : false;

    this.logger.warn(
      `[public-leads] duplicate phone - repeat enquiry appended to lead=${existing.id} org=${orgId}` +
        (reopened ? ' (was SPAM, reopened to NEW)' : ''),
    );
    return { ok: true, id: existing.id, state: reopened ? 'NEW' : existing.state };
  }

  /**
   * SPAM -> NEW on a repeat enquiry (owner decision, 2026-12-17).
   *
   * Goes through `canTransition` rather than a bare UPDATE so the edge has to stay
   * legal in the state machine: if SPAM ever loses its undo, this call fails loudly
   * here instead of leaving a lead that looks reopened but is not.
   *
   * The STATUS_CHANGE row is written by hand because this path has no user action
   * behind it - the trigger is the customer messaging us - and the timeline should
   * say so rather than claim a rep moved it.
   */
  private async reopenSpamLead(actor: JwtPayload, leadId: string, orgId: string): Promise<boolean> {
    const decision = canTransition({ from: 'SPAM', to: 'NEW', role: 'ADMIN' });
    if (!decision.ok) {
      this.logger.error(
        `[public-leads] SPAM lead=${leadId} cannot be reopened (${decision.code}) - the state machine has no SPAM -> NEW edge`,
      );
      return false;
    }

    await withRlsContext(
      this.client,
      { userId: actor.sub, role: 'ADMIN', organizationId: orgId },
      async (tx) => {
        const client = tx as unknown as PrismaClient;
        await client.lead.update({ where: { id: leadId }, data: { state: 'NEW' } });
        await client.activity.create({
          data: {
            leadId,
            organizationId: orgId,
            userId: actor.sub,
            type: 'STATUS_CHANGE',
            body: 'Reopened as New: the number sent us another message after being marked as spam.',
          },
        });
      },
    );

    return true;
  }

  /** Resolve an org slug -> org id. Falls back to PUBLIC_ORG_ID env when the
   *  landing sends no slug. Organization is FORCE RLS and org-select policies
   *  require id == app.user_org_id, so the lookup runs with the context
   *  scoped to the configured PUBLIC_ORG_ID (the single org in this deploy)
   *  and confirms the slug maps to that org. Throws if neither is available
   *  or the slug doesn't resolve to the configured org. */
  private async resolveOrgId(slug: string | undefined): Promise<string> {
    const fallback = process.env['PUBLIC_ORG_ID'] ?? '';
    if (fallback === '') {
      throw new BadRequestException(
        'PUBLIC_ORG_ID is not configured - provide orgSlug or set the fallback',
      );
    }
    if (slug && slug.trim().length > 0) {
      const resolved = await withRlsContext(
        this.client,
        { ...SERVICE_CTX, organizationId: fallback },
        (tx) =>
          (tx as unknown as PrismaClient).organization.findUnique({
            where: { slug: slug.trim() },
            select: { id: true },
          }),
      );
      if (resolved === null || resolved.id !== fallback) {
        throw new BadRequestException(
          `orgSlug "${slug}" does not resolve to the configured organization`,
        );
      }
      return fallback;
    }
    return fallback;
  }

  /** Resolve a project slug -> project id (scoped to the org).
   *
   *  T-LEAD-PROJECT-REQUIRED (2026-09-16): a Lead MUST have a project, so this
   *  never returns null for a successful resolution. It previously returned null
   *  when neither a slug nor the env fallback was configured, which silently
   *  created a project-less lead - the exact corruption this change removes.
   *  Misconfiguration now fails loudly (see the throws below) instead of
   *  producing data that no project surface can ever show. */
  private async resolveProjectId(slug: string | undefined, orgId: string): Promise<string> {
    const fallback = process.env['LEADS_FALLBACK_PROJECT_ID'] ?? '';
    if (slug && slug.trim().length > 0) {
      const project = await withRlsContext(
        this.client,
        { ...SERVICE_CTX, organizationId: orgId },
        (tx) =>
          (tx as unknown as PrismaClient).project.findFirst({
            where: { slug: slug.trim(), organizationId: orgId },
            select: { id: true },
          }),
      );
      if (project === null) {
        throw new BadRequestException(
          `projectSlug "${slug}" does not resolve to a project in this organization`,
        );
      }
      return project.id;
    }
    if (fallback === '') {
      // T-LEAD-PROJECT-REQUIRED: fail loudly. Returning null here is how a
      // project-less lead got created; a landing enquiry that cannot be given a
      // project is a CONFIGURATION fault, and losing the enquiry is worse than
      // a 500 the operator can see and fix.
      throw new BadRequestException(
        'No project for this lead: the form sent no projectSlug and LEADS_FALLBACK_PROJECT_ID is not configured.',
      );
    }
    // Verify the fallback project actually exists + belongs to this org, so
    // a stale/misconfigured fallback doesn't silently create lead orphans.
    const project = await withRlsContext(
      this.client,
      { ...SERVICE_CTX, organizationId: orgId },
      (tx) =>
        (tx as unknown as PrismaClient).project.findFirst({
          where: { id: fallback, organizationId: orgId },
          select: { id: true },
        }),
    );
    if (project === null) {
      // Same reasoning: a stale fallback is a configuration fault, not a reason
      // to write a lead that no project surface can ever display.
      throw new BadRequestException(
        `LEADS_FALLBACK_PROJECT_ID "${fallback}" does not resolve to a project in this organization.`,
      );
    }
    return project.id;
  }

  /** Validate an optional caller-supplied owner. Returns the owner id when it
   *  is provided AND resolves to a real user in the org; null otherwise (the
   *  caller never forces an owner). Invalid ids are ignored, not rejected, so
   *  a bad/malicious ownerId can't block lead capture or dump leads onto
   *  unrelated staff. */
  private async validateOwner(ownerId: string, orgId: string): Promise<string | null> {
    const id = ownerId.trim();
    if (id === '') return null;
    const user = await this.prisma.$client.user.findUnique({
      where: { id },
      select: { id: true, organizationId: true },
    });
    if (user === null || user.organizationId !== orgId) {
      this.logger.warn(
        `[public-leads] owner override rejected: ownerId=${id} is not a valid user in org=${orgId}`,
      );
      return null;
    }
    return user.id;
  }
}
