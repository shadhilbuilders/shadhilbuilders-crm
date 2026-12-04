// Facebook/Meta Lead Ads (instant form) ingress - 2026-12-04.
//
// Meta posts a `leadgen` change to the Page webhook the moment a buyer submits
// an instant form. This service turns that notification into a real CRM Lead:
//
//   1. dedup on the leadgen_id (WebhookEvent.externalId, source META_LEADGEN)
//   2. fetch the submitted field_data from the Graph API
//   3. map the form answers onto the public-lead DTO
//   4. create the lead through PublicLeadsService, so it lands on the
//      manager-assignment engine exactly like a landing enquiry
//
// Why PublicLeadsService and not LeadsService directly: that service already
// resolves the org (PUBLIC_ORG_ID), the destination project (projectSlug or
// LEADS_FALLBACK_PROJECT_ID), the attribution actor, the source vocabulary
// ('facebook' normalises to META_AD) and the email fact ledger. Reimplementing
// any of that here would be a second copy of the rules.
//
// It shares the WhatsApp webhook's Meta app: same X-Hub-Signature-256 secret,
// same raw-body capture, same WebhookEvent table. The only new Meta-side config
// is the `leads_retrieval` permission and the Page's `leadgen` subscription.
import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { withRlsContext, type PrismaClient } from '@shadhil/database';
import type { PublicCreateLeadDto } from '@shadhil/api-types';

import { PrismaService } from '../prisma/prisma.module';
import { PublicLeadsService } from '../public-leads/public-leads.service';

/** Meta Graph API version, kept in step with whatsapp.client.ts and the
 *  current Lead Ads docs (graph.facebook.com/v27.0 in the May-2026 examples). */
const GRAPH_API_VERSION = 'v27.0';

/** DI token for the Graph lead fetcher, so tests can inject a fake. */
export const LEADGEN_FETCHER = Symbol('LEADGEN_FETCHER');

// ── Graph shapes (subset we read) ────────────────────────────────────
export interface LeadgenField {
  name: string;
  values: string[];
}
export interface FetchedLead {
  id: string;
  created_time?: string;
  field_data?: LeadgenField[];
}

export interface LeadFetcher {
  fetchLead(leadgenId: string): Promise<FetchedLead>;
}

/**
 * The leadgen_id in the webhook is a pointer, not the data: Meta sends only the
 * id, and the answers live behind the Graph API. This fetches them with the
 * Page access token.
 */
export class GraphLeadFetcher implements LeadFetcher {
  constructor(
    private readonly accessToken: string,
    private readonly version = GRAPH_API_VERSION,
  ) {}

  static fromEnv(): GraphLeadFetcher {
    return new GraphLeadFetcher(process.env['FB_PAGE_TOKEN'] ?? '');
  }

  async fetchLead(leadgenId: string): Promise<FetchedLead> {
    if (this.accessToken.length === 0) {
      throw new Error('FB_PAGE_TOKEN is not set; cannot fetch Facebook lead details');
    }
    const url =
      `https://graph.facebook.com/${this.version}/${encodeURIComponent(leadgenId)}` +
      `?fields=field_data,created_time&access_token=${encodeURIComponent(this.accessToken)}`;
    const res = await fetch(url);
    const body = (await res.json()) as {
      error?: { message?: string; code?: number };
      id?: string;
      created_time?: string;
      field_data?: LeadgenField[];
    };
    if (!res.ok || body.error !== undefined) {
      const detail = body.error?.message ?? `HTTP ${res.status}`;
      throw new Error(`Graph lead fetch failed for ${leadgenId}: ${detail}`);
    }
    return {
      id: body.id ?? leadgenId,
      created_time: body.created_time,
      field_data: body.field_data,
    };
  }
}

// ── Field mapping (pure, unit-tested) ────────────────────────────────
// Field names are whatever the ad form author typed, normalised to lowercase
// with spaces/underscores folded together. The alias lists cover the names Meta
// offers by default plus the common hand-typed variants.
const NAME_KEYS = ['full_name', 'fullname', 'name'];
const FIRST_KEYS = ['first_name', 'firstname'];
const LAST_KEYS = ['last_name', 'lastname'];
const PHONE_KEYS = ['phone_number', 'phonenumber', 'phone', 'mobile', 'mobile_number'];
const EMAIL_KEYS = ['email', 'e_mail', 'email_address'];

function normaliseFieldName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '_');
}

function firstValue(fields: LeadgenField[], keys: readonly string[]): string {
  for (const field of fields) {
    if (!keys.includes(normaliseFieldName(field.name))) continue;
    const value = (field.values ?? []).map((v) => v.trim()).find((v) => v.length > 0);
    if (value !== undefined) return value;
  }
  return '';
}

/**
 * Map Meta `field_data` onto the three values a Lead needs. A form that collects
 * a single full_name is common; first_name + last_name is the fallback. Anything
 * else (city, budget, custom questions) is left out on purpose: the Lead create
 * path rejects unknown fields, and the rep reads the raw answers on the lead's
 * timeline via the webhook payload, which stays stored in WebhookEvent.
 */
export function mapLeadFields(fieldData: LeadgenField[] | undefined): {
  fullName: string;
  phone: string;
  email: string;
} {
  const fields = fieldData ?? [];
  let fullName = firstValue(fields, NAME_KEYS);
  if (fullName.length === 0) {
    const first = firstValue(fields, FIRST_KEYS);
    const last = firstValue(fields, LAST_KEYS);
    fullName = `${first} ${last}`.trim();
  }
  return {
    fullName,
    phone: firstValue(fields, PHONE_KEYS),
    email: firstValue(fields, EMAIL_KEYS),
  };
}

// ── Dedup store seam (DB in prod, in-memory in tests) ────────────────
export type ClaimResult = 'new' | 'pending' | 'processed';

export interface LeadgenEventStore {
  /** Claim the leadgen_id. 'processed' means already handled; 'pending' means a
   *  prior attempt failed and should be retried; 'new' means first sighting. */
  claim(organizationId: string, externalId: string, payload: unknown): Promise<ClaimResult>;
  /** Record success (processed, no error). */
  markDone(organizationId: string, externalId: string): Promise<void>;
  /** Record failure. retryable=false marks the event processed so Meta's retry
   *  does not re-run a doomed event; retryable=true leaves it pending. */
  markError(
    organizationId: string,
    externalId: string,
    error: string,
    retryable: boolean,
  ): Promise<void>;
}

@Injectable()
export class PrismaLeadgenEventStore implements LeadgenEventStore {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private get client(): PrismaClient {
    return this.prisma.$client;
  }

  private ctx(organizationId: string) {
    // The webhook runs as the system, not a staff user. CRON_SERVICE + the org
    // is the same context the WhatsApp handler uses to write WebhookEvent; the
    // webhook_cron_service_all policy is org-scoped and matches it.
    return { userId: 'CRON_SERVICE', role: 'CRON_SERVICE' as const, organizationId };
  }

  async claim(organizationId: string, externalId: string, payload: unknown): Promise<ClaimResult> {
    return withRlsContext(this.client, this.ctx(organizationId), async (tx) => {
      const client = tx as unknown as PrismaClient;
      try {
        await client.webhookEvent.create({
          data: {
            source: 'META_LEADGEN',
            externalId,
            payload: payload as object,
            organizationId,
          },
        });
        return 'new';
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2002') throw error;
        const existing = await client.webhookEvent.findUnique({
          where: { externalId },
          select: { processed: true },
        });
        return existing?.processed === true ? 'processed' : 'pending';
      }
    });
  }

  async markDone(organizationId: string, externalId: string): Promise<void> {
    await withRlsContext(this.client, this.ctx(organizationId), (tx) =>
      (tx as unknown as PrismaClient).webhookEvent.update({
        where: { externalId },
        data: { processed: true, processedAt: new Date(), error: null },
      }),
    );
  }

  async markError(
    organizationId: string,
    externalId: string,
    error: string,
    retryable: boolean,
  ): Promise<void> {
    await withRlsContext(this.client, this.ctx(organizationId), (tx) =>
      (tx as unknown as PrismaClient).webhookEvent.update({
        where: { externalId },
        data: {
          processed: retryable ? false : true,
          processedAt: retryable ? null : new Date(),
          error: error.slice(0, 2000),
        },
      }),
    );
  }
}

// ── The leadgen change handler ───────────────────────────────────────
/** The `value` block of one `leadgen` change. Meta also sends page_id at the
 *  entry level; the controller threads it into this shape. */
export interface LeadgenValue {
  // Meta's docs show these as numbers, but real payloads deliver them as
  // strings because a 15-18 digit id does not fit a JSON number safely. Accept
  // both and normalise through idString().
  leadgen_id?: string | number;
  page_id?: string | number;
  form_id?: string | number;
  created_time?: string | number;
  [key: string]: unknown;
}

export type LeadgenOutcome =
  | { status: 'created'; leadId: string }
  | { status: 'duplicate' }
  | { status: 'rejected'; reason: string }
  | { status: 'retry'; reason: string }
  | { status: 'ignored'; reason: string };

function errorMessage(error: unknown): string {
  // Nest's HttpException.message is the generic "Bad Request Exception"; the
  // reason a human needs (e.g. PublicLeadsService's "No project for this lead"
  // or "Please enter a valid phone number") lives in getResponse().
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    if (response !== null && typeof response === 'object') {
      const message = (response as { message?: unknown }).message;
      if (Array.isArray(message)) return message.join('; ');
      if (typeof message === 'string' && message.length > 0) return message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/** Meta ids arrive as a string in real payloads and as a number in the docs.
 *  Normalise both to a trimmed string; anything else is empty (ignored). */
export function idString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** A 4xx from the create path is a data problem (bad phone, unknown project);
 *  retrying will not fix it. Everything else (network, 5xx, DB stall) is worth
 *  a Meta retry. */
function isPermanentFailure(error: unknown): boolean {
  return error instanceof HttpException && error.getStatus() < 500;
}

@Injectable()
export class MetaLeadgenService {
  private readonly logger = new Logger(MetaLeadgenService.name);

  constructor(
    @Inject(PublicLeadsService) private readonly publicLeads: PublicLeadsService,
    @Inject(PrismaLeadgenEventStore) private readonly events: LeadgenEventStore,
    @Optional() @Inject(LEADGEN_FETCHER) private readonly fetcher?: LeadFetcher,
  ) {}

  async handle(value: LeadgenValue): Promise<LeadgenOutcome> {
    const leadgenId = idString(value.leadgen_id);
    if (leadgenId.length === 0) return { status: 'ignored', reason: 'no leadgen_id' };

    const organizationId = (process.env['PUBLIC_ORG_ID'] ?? '').trim();
    if (organizationId.length === 0) {
      return { status: 'ignored', reason: 'PUBLIC_ORG_ID is not configured' };
    }

    // If a single Page id is configured, reject changes from any other Page. Not
    // a hard security boundary (the signature is), but it stops a mis-subscribed
    // app from filing another business's leads into this tenant.
    const expectedPage = (process.env['FB_PAGE_ID'] ?? '').trim();
    const incomingPage = idString(value.page_id);
    if (expectedPage.length > 0 && incomingPage.length > 0 && incomingPage !== expectedPage) {
      return { status: 'ignored', reason: `page ${incomingPage} is not the configured Page` };
    }

    const claim = await this.events.claim(organizationId, leadgenId, value);
    if (claim === 'processed') return { status: 'duplicate' };

    if (this.fetcher === undefined) {
      await this.events.markError(organizationId, leadgenId, 'no Graph fetcher configured', false);
      return { status: 'rejected', reason: 'no Graph fetcher configured' };
    }

    let lead: FetchedLead;
    try {
      lead = await this.fetcher.fetchLead(leadgenId);
    } catch (error) {
      const message = errorMessage(error);
      await this.events.markError(organizationId, leadgenId, `graph: ${message}`, true);
      this.logger.error(`[meta-leadgen] Graph fetch failed leadgen=${leadgenId}: ${message}`);
      return { status: 'retry', reason: message };
    }

    const mapped = mapLeadFields(lead.field_data);
    if (mapped.fullName.length === 0 || mapped.phone.length === 0) {
      const reason = `missing ${mapped.fullName.length === 0 ? 'name' : 'phone'} in leadgen ${leadgenId}`;
      await this.events.markError(organizationId, leadgenId, reason, false);
      this.logger.warn(`[meta-leadgen] rejected leadgen=${leadgenId}: ${reason}`);
      return { status: 'rejected', reason };
    }

    const dto: PublicCreateLeadDto = {
      fullName: mapped.fullName,
      phone: mapped.phone,
      email: mapped.email.length > 0 ? mapped.email : undefined,
      // 'facebook' normalises to the canonical META_AD source, so the
      // manager-assignment rules that target Meta ads fire for these leads.
      source: 'META_AD',
      projectSlug: (process.env['FB_LEADGEN_PROJECT_SLUG'] ?? '').trim() || undefined,
    };

    try {
      const result = await this.publicLeads.createLead(dto);
      await this.events.markDone(organizationId, leadgenId);
      this.logger.log(
        `[meta-leadgen] created lead=${result.id} state=${result.state} leadgen=${leadgenId}`,
      );
      return { status: 'created', leadId: result.id };
    } catch (error) {
      const message = errorMessage(error);
      const permanent = isPermanentFailure(error);
      await this.events.markError(organizationId, leadgenId, message, !permanent);
      if (permanent) {
        this.logger.warn(`[meta-leadgen] rejected leadgen=${leadgenId}: ${message}`);
        return { status: 'rejected', reason: message };
      }
      this.logger.error(`[meta-leadgen] transient create failure leadgen=${leadgenId}: ${message}`);
      return { status: 'retry', reason: message };
    }
  }
}
