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
import type { LeadBudgetBand, PublicCreateLeadDto } from '@shadhil/api-types';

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
  /** Meta attaches these ids to the lead itself (2026-12-10). */
  form_id?: string;
  ad_id?: string;
  adset_id?: string;
  campaign_id?: string;
}

/**
 * Where the lead came from, resolved to names (2026-12-10, owner).
 *
 * The webhook carries `form_id` and the lead carries `campaign_id`/`adset_id`/
 * `ad_id`, but not a single NAME - a rep reading "campaign_id=120210..." learns
 * nothing. Names need their own Graph lookups against those objects.
 */
export interface LeadAttribution {
  campaignId?: string;
  campaignName?: string;
  adsetName?: string;
  adName?: string;
  formId?: string;
  formName?: string;
}

export interface LeadFetcher {
  fetchLead(leadgenId: string): Promise<FetchedLead>;
  /**
   * Best-effort names for the ids on the lead. Optional so a test double can
   * skip it; a fetcher that implements it must never throw - attribution is
   * worth one extra request, never a lost lead.
   */
  fetchAttribution?(lead: FetchedLead): Promise<LeadAttribution>;
}

/** A Graph id arrives as a string, but older endpoints answer with a number. */
type GraphId = string | number;

/** The subset of a Graph response this file reads. */
interface GraphNode {
  error?: { message?: string; code?: number };
  id?: GraphId;
  name?: string;
  created_time?: string;
  field_data?: LeadgenField[];
  form_id?: GraphId;
  ad_id?: GraphId;
  adset_id?: GraphId;
  campaign_id?: GraphId;
  campaign?: { id?: GraphId; name?: string };
  adset?: { id?: GraphId; name?: string };
  business?: { id?: string; name?: string };
  data?: Array<{ id?: GraphId; name?: string }>;
}

function cleanName(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The leadgen_id in the webhook is a pointer, not the data: Meta sends only the
 * id, and the answers live behind the Graph API. This fetches them with the
 * Page access token.
 *
 * Ads objects turn out to be readable with that same token, verified against
 * the live account on 2026-12-10:
 *   /<ad_id>?fields=name,campaign{id,name},adset{id,name}   -> works
 *   /<adset_id>?fields=name                                  -> works
 *   Page -> business -> owned_ad_accounts -> act_<id>         -> works
 *   /act_<id>/campaigns?filtering=[...EQUAL value:"<id>"]     -> works
 *   /<campaign_id>?fields=name                                -> REFUSED,
 *     "Unsupported get request". A campaign is only readable through its ad
 *     account, so the name comes from the filtered listing.
 * FB_ADS_TOKEN / FB_AD_ACCOUNT_ID stay as optional overrides for a system-user
 * token or an account the Page is not linked to.
 */
export class GraphLeadFetcher implements LeadFetcher {
  private readonly adsToken: string;
  private adAccountIdPromise?: Promise<string | undefined>;

  constructor(
    private readonly accessToken: string,
    private readonly version = GRAPH_API_VERSION,
    adsToken?: string,
  ) {
    this.adsToken = (adsToken ?? process.env['FB_ADS_TOKEN'] ?? '').trim() || accessToken;
  }

  static fromEnv(): GraphLeadFetcher {
    return new GraphLeadFetcher(process.env['FB_PAGE_TOKEN'] ?? '');
  }

  async fetchLead(leadgenId: string): Promise<FetchedLead> {
    if (this.accessToken.length === 0) {
      throw new Error('FB_PAGE_TOKEN is not set; cannot fetch Facebook lead details');
    }
    const body = await this.getJson(
      `${encodeURIComponent(leadgenId)}` +
        `?fields=field_data,created_time,form_id,ad_id,adset_id,campaign_id`,
      leadgenId,
    );
    return {
      id: idString(body.id) || leadgenId,
      created_time: body.created_time,
      field_data: body.field_data,
      form_id: idString(body.form_id) || undefined,
      ad_id: idString(body.ad_id) || undefined,
      adset_id: idString(body.adset_id) || undefined,
      campaign_id: idString(body.campaign_id) || undefined,
    };
  }

  /**
   * Resolve the ids on a lead to the names a rep recognises (2026-12-10).
   *
   * One read does most of it: the AD node expands to its campaign and ad set.
   * Everything is best-effort - a deleted ad or a Page not linked to the ad
   * account costs that name, never the lead.
   */
  async fetchAttribution(lead: FetchedLead): Promise<LeadAttribution> {
    const ads = this.adsToken;
    let campaignName: string | undefined;
    let adsetName: string | undefined;
    let adName: string | undefined;
    let campaignId = lead.campaign_id;

    if (lead.ad_id !== undefined && lead.ad_id.length > 0) {
      try {
        const ad = await this.getJson(
          `${encodeURIComponent(lead.ad_id)}?fields=name,campaign{id,name},adset{id,name}`,
          lead.ad_id,
          ads,
        );
        adName = cleanName(ad.name);
        campaignName = cleanName(ad.campaign?.name);
        adsetName = cleanName(ad.adset?.name);
        // The ad carries the campaign even when the lead node did not.
        campaignId = campaignId ?? (idString(ad.campaign?.id) || undefined);
      } catch {
        // fall through to the individual lookups
      }
    }
    if (adsetName === undefined && lead.adset_id !== undefined && lead.adset_id.length > 0) {
      adsetName = await this.nodeName(lead.adset_id, ads);
    }
    if (campaignName === undefined && campaignId !== undefined) {
      campaignName = await this.campaignNameById(campaignId, ads);
    }
    // The form belongs to the Page, and that read is proven.
    const formName =
      lead.form_id === undefined ? undefined : await this.nodeName(lead.form_id, this.accessToken);

    return {
      campaignId,
      campaignName,
      adsetName,
      adName,
      formId: lead.form_id,
      formName,
    };
  }

  private async nodeName(id: string, token: string): Promise<string | undefined> {
    try {
      const body = await this.getJson(`${encodeURIComponent(id)}?fields=name`, id, token);
      return cleanName(body.name);
    } catch {
      return undefined;
    }
  }

  /**
   * Campaign by id. The node itself answers "Unsupported get request", so the
   * name comes from the ad account's campaign listing filtered to that id.
   */
  private async campaignNameById(campaignId: string, token: string): Promise<string | undefined> {
    const account = await this.adAccountId(token);
    if (account === undefined) return undefined;
    try {
      const filtering = encodeURIComponent(
        JSON.stringify([{ field: 'id', operator: 'EQUAL', value: campaignId }]),
      );
      const body = await this.getJson(
        `${account}/campaigns?fields=id,name&filtering=${filtering}`,
        account,
        token,
      );
      return cleanName(body.data?.[0]?.name);
    } catch {
      return undefined;
    }
  }

  /** The ad account behind the Page's business, resolved once per process. */
  private adAccountId(token: string): Promise<string | undefined> {
    this.adAccountIdPromise ??= this.resolveAdAccountId(token);
    return this.adAccountIdPromise;
  }

  private async resolveAdAccountId(token: string): Promise<string | undefined> {
    const explicit = (process.env['FB_AD_ACCOUNT_ID'] ?? '').trim();
    if (explicit.length > 0) {
      return explicit.startsWith('act_') ? explicit : `act_${explicit}`;
    }
    try {
      const pageId = (process.env['FB_PAGE_ID'] ?? '').trim();
      const page = await this.getJson(
        `${pageId.length > 0 ? pageId : 'me'}?fields=business{id}`,
        'page business',
        token,
      );
      const businessId = page.business?.id;
      if (businessId === undefined) return undefined;
      const accounts = await this.getJson(
        `${businessId}/owned_ad_accounts?fields=id&limit=1`,
        businessId,
        token,
      );
      return idString(accounts.data?.[0]?.id) || undefined;
    } catch {
      return undefined;
    }
  }

  private async getJson(
    pathWithQuery: string,
    contextId: string,
    token: string = this.accessToken,
  ): Promise<GraphNode> {
    const url =
      `https://graph.facebook.com/${this.version}/${pathWithQuery}` +
      (pathWithQuery.includes('?') ? '&' : '?') +
      `access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url);
    const body = (await res.json()) as GraphNode;
    if (!res.ok || body.error !== undefined) {
      const detail = body.error?.message ?? `HTTP ${res.status}`;
      throw new Error(`Graph request failed for ${contextId}: ${detail}`);
    }
    return body;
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
/** The question whose answer becomes `Lead.budget` (2026-12-10). */
const BUDGET_KEYS = ['budget', 'preferred_budget', 'what_is_your_preferred_budget', 'budget_range'];

function normaliseFieldName(raw: string): string {
  // Meta form authors type the question as they speak it ("What is your
  // preferred budget?"), so punctuation is noise for matching: fold runs of
  // non-alphanumerics to one underscore and trim the ends.
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Human label for the notes line: "what_is_your_preferred_budget" ->
 *  "What is your preferred budget". Keeps the rep's clue readable without
 *  pretending we know the ad's exact wording. */
function labelFor(raw: string): string {
  const text = raw.trim().replace(/[_\s]+/g, ' ');
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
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
 * Read a rupee amount out of a form answer and express it in crore.
 *
 * The forms are written the way builders quote: "₹1.30 Cr – ₹1.50 Cr",
 * "50 lakh – 1 Cr", "Above 5 Cr". Handles the ₹ symbol, the en dash Meta
 * inserts, "Cr"/"Crore"/"Crores", "L"/"Lakh"/"Lakhs"/"Lac". Returns null when
 * the answer carries no number at all.
 */
function croreAmounts(answer: string): number[] {
  const text = answer.toLowerCase().replace(/[₹,]/g, ' ');
  const pattern = /(\d+(?:\.\d+)?)\s*(crores?|crs?|cr|lakhs?|lacs?|l|k)?/g;
  const amounts: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const value = Number.parseFloat(match[1]!);
    if (!Number.isFinite(value)) continue;
    const unit = match[2] ?? '';
    const inCrore = unit.startsWith('l') ? value / 100 : value;
    amounts.push(inCrore);
  }
  return amounts;
}

/**
 * Map a budget ANSWER to the band `Lead.budget` stores (2026-12-10).
 *
 * A range becomes its midpoint: "1.30 Cr - 1.50 Cr" is 1.4 Cr, which is the
 * band a rep would file it under by hand. Nothing numeric ("Not decided") is
 * NOT_DECIDED only when the answer says so; a blank or unparseable answer is
 * null, which means "we do not know" and is different from "they said undecided".
 */
export function parseBudgetBand(answer: string): LeadBudgetBand | null {
  const value = answer.trim();
  if (value.length === 0) return null;
  const amounts = croreAmounts(value);
  if (amounts.length === 0) {
    return /not\s*(yet\s*)?decide|undecided|can'?t\s*say/.test(value.toLowerCase())
      ? 'NOT_DECIDED'
      : null;
  }
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  const mid = (low + high) / 2;
  // "Under 50 lakh" and "Above 5 Cr" are open-ended: nudge past the boundary so
  // the band the buyer meant wins, not the band the number happens to sit on.
  const lowered = value.toLowerCase();
  const edge = /\b(under|below|less than|upto|up to)\b/.test(lowered)
    ? -0.001
    : /\b(above|over|more than)\b/.test(lowered) || /\+/.test(value)
      ? 0.001
      : 0;
  const point = mid + edge;
  if (point < 0.5) return 'UNDER_50L';
  if (point < 1) return 'FROM_50L_TO_1CR';
  if (point < 2) return 'FROM_1CR_TO_2CR';
  if (point <= 5) return 'FROM_2CR_TO_5CR';
  return 'ABOVE_5CR';
}

/**
 * The whole form, not the three fields a Lead needs (2026-12-10, owner).
 *
 * It used to map name/phone/email and drop everything else, on the theory that
 * "the rep reads the raw answers on the lead's timeline". They cannot: the
 * payload sits in WebhookEvent, which no screen renders. So a buyer who told
 * the ad form their budget, city and that they want a site visit arrived as a
 * bare name and number, and the telecaller asked all of it again on the call.
 *
 * Now: budget goes to its own column (so it filters and reports), and every
 * other answer becomes one `Label: answer` line in the lead's notes, in the
 * order the form asked. Name, phone and email are not repeated there - they are
 * already columns.
 */
export function mapLeadFields(fieldData: LeadgenField[] | undefined): {
  fullName: string;
  phone: string;
  email: string;
  budget: LeadBudgetBand | null;
  notes: string;
} {
  const fields = fieldData ?? [];
  let fullName = firstValue(fields, NAME_KEYS);
  if (fullName.length === 0) {
    const first = firstValue(fields, FIRST_KEYS);
    const last = firstValue(fields, LAST_KEYS);
    fullName = `${first} ${last}`.trim();
  }

  const consumed = new Set([
    ...NAME_KEYS,
    ...FIRST_KEYS,
    ...LAST_KEYS,
    ...PHONE_KEYS,
    ...EMAIL_KEYS,
    ...BUDGET_KEYS,
  ]);

  let budget: LeadBudgetBand | null = null;
  const lines: string[] = [];
  for (const field of fields) {
    const key = normaliseFieldName(field.name);
    const value = (field.values ?? []).map((v) => v.trim()).find((v) => v.length > 0) ?? '';
    if (value.length === 0) continue;
    if (BUDGET_KEYS.includes(key)) {
      budget = parseBudgetBand(value);
      lines.push(`${labelFor(field.name)}: ${value}`);
      continue;
    }
    if (consumed.has(key)) continue;
    lines.push(`${labelFor(field.name)}: ${value}`);
  }

  return {
    fullName,
    phone: firstValue(fields, PHONE_KEYS),
    email: firstValue(fields, EMAIL_KEYS),
    budget,
    // The Lead.notes column and the public DTO both cap at 2,000 characters.
    notes: lines.join('\n').slice(0, 2000),
  };
}

/**
 * The lead's notes: where it came from, then what the buyer said (2026-12-10).
 *
 * Attribution goes first because it answers the telecaller's opening question
 * ("which ad is this?"), and the form answers follow in the order the form
 * asked them. Both parts are capped together at the 2,000-character column.
 */
export function composeNotes(attribution: LeadAttribution | undefined, formNotes: string): string {
  const lines: string[] = [];
  if (attribution !== undefined) {
    const withId = (name: string | undefined, id: string | undefined): string =>
      name !== undefined ? (id !== undefined ? `${name} (${id})` : name) : (id ?? '');
    if (attribution.campaignName !== undefined || attribution.campaignId !== undefined) {
      lines.push(`Meta campaign: ${withId(attribution.campaignName, attribution.campaignId)}`);
    }
    if (attribution.adsetName !== undefined) lines.push(`Meta ad set: ${attribution.adsetName}`);
    if (attribution.adName !== undefined) lines.push(`Meta ad: ${attribution.adName}`);
    if (attribution.formName !== undefined || attribution.formId !== undefined) {
      lines.push(`Meta form: ${withId(attribution.formName, attribution.formId)}`);
    }
  }
  if (formNotes.trim().length > 0) lines.push(formNotes.trim());
  return lines.join('\n').slice(0, 2000);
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

    // Which ad brought this lead. Never fatal: a name that cannot be resolved
    // (deleted ad, token without ads_read) costs the notes line, not the lead.
    let attribution: LeadAttribution | undefined;
    if (this.fetcher.fetchAttribution !== undefined) {
      try {
        attribution = await this.fetcher.fetchAttribution(lead);
      } catch (error) {
        this.logger.warn(
          `[meta-leadgen] attribution lookup failed leadgen=${leadgenId}: ${errorMessage(error)}`,
        );
      }
    }
    const notes = composeNotes(attribution, mapped.notes);

    const dto: PublicCreateLeadDto = {
      fullName: mapped.fullName,
      phone: mapped.phone,
      email: mapped.email.length > 0 ? mapped.email : undefined,
      // 2026-12-10: the rest of the form travels with the lead. The budget is a
      // real column (it filters and reports); every remaining answer - city,
      // post code, "would you like a site visit" - arrives as the notes text, so
      // the telecaller opens the lead knowing what the buyer already said
      // instead of asking it all again on the call. The campaign, ad set, ad and
      // form names lead the notes so the rep can see which ad this came from.
      budget: mapped.budget ?? undefined,
      message: notes.length > 0 ? notes : undefined,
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
