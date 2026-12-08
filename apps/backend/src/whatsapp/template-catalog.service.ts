// Template copy, read from Meta instead of guessed.
//
// WHY THIS EXISTS. Every WhatsApp template send writes a Message row BEFORE the
// outbox row, and until now that row held a sentence naming the template
// ("Welcome message sent (shadhil_welcome_enquiry).") because the CRM never knew
// the approved copy. Staff reading a thread therefore saw a template NAME where
// the customer saw a message, on both the lead chat pane and the WhatsApp inbox.
//
// The copy lives in Meta, in the WABA that owns the sending number, and
// `WhatsAppClient.listTemplates()` already reads it. This service is the single
// reader: one cached fetch (10 min TTL, shared across callers), so a thread read
// or a template send costs zero extra network calls in the common case.
//
// DEGRADES, NEVER BLOCKS. A Graph outage or a missing WABA id returns null, and
// every caller falls back to the sentence it wrote before this existed. A send
// must never fail because we could not fetch marketing copy.
import { Inject, Injectable, Logger } from '@nestjs/common';

import { WhatsAppClient, type WhatsAppTemplateSummary } from './whatsapp.client';

/** How long a fetched template list is trusted. Editing copy in Meta is rare. */
const CACHE_TTL_MS = 10 * 60 * 1000;
/** After a failed fetch, wait this long before trying Meta again. */
const FAILURE_BACKOFF_MS = 60 * 1000;

/**
 * Fill Meta's placeholders: `{{1}}`, `{{2}}`, `{{ name }}`.
 *
 * Positional and named placeholders are the same substitution - the template's
 * declared parameter list decides which keys the caller passes. A key with no
 * value is left as `{{n}}` on purpose: an empty string would silently read as
 * "there is no site" in a message we cannot retract.
 */
export function renderTemplateText(
  text: string,
  vars: Record<string, string> | null | undefined,
): string {
  if (vars === null || vars === undefined) return text;
  return text.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (whole, key: string) => {
    const value = vars[key];
    return typeof value === 'string' && value.length > 0 ? value : whole;
  });
}

/**
 * Coerce the outbox row's JSON `templateVars` into a string map. Numbers and
 * nested objects are dropped: Meta's body variables are text, and a wrong type
 * must not print "[object Object]" into a customer message.
 */
export function asStringMap(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return Object.keys(out).length === 0 ? null : out;
}

/**
 * Copy for a template, or null when the catalog is absent or cannot answer.
 *
 * One call site shape for every writer: a send must never fail because Meta
 * could not supply marketing copy, and the caller keeps its placeholder then.
 * Pass the catalog straight from an @Optional() dependency, which may be
 * undefined in unit tests.
 */
export async function templateTextOrNull(
  catalog: WhatsAppTemplateCatalog | undefined,
  templateName: string,
): Promise<string | null> {
  if (catalog === undefined) return null;
  try {
    return await catalog.textFor(templateName);
  } catch {
    // textFor swallows its own failures; this is belt and braces.
    return null;
  }
}

/**
 * The three sentences written into Message.body before the copy was known. Kept
 * in one place so the writer and the read-side repair cannot disagree.
 */
export type TemplateMessageKind = 'welcome' | 'checkin' | 'reminder';

export function templatePlaceholderBody(kind: TemplateMessageKind, templateName: string): string {
  switch (kind) {
    case 'welcome':
      return `Welcome message sent (${templateName}).`;
    case 'checkin':
      return `Site visit check-in sent (${templateName}).`;
    case 'reminder':
      return `Site visit reminder sent to the customer (${templateName}).`;
  }
}

/**
 * Body to store for a template send: the approved copy with the variables
 * filled, or the placeholder sentence when the catalog could not supply it.
 */
export function templateMessageBody(
  text: string | null,
  vars: Record<string, string>,
  kind: TemplateMessageKind,
  templateName: string,
): string {
  const fallback = templatePlaceholderBody(kind, templateName);
  if (text === null || text.trim().length === 0) return fallback;
  const rendered = renderTemplateText(text, vars).trim();
  return rendered.length === 0 ? fallback : rendered;
}

/**
 * Is this stored body one of the placeholder sentences written before the copy
 * was known? Compared against the template name on the outbox row, so a real
 * freeform message that happens to say "Welcome message sent" is never touched.
 */
export function isTemplatePlaceholderBody(templateName: string, body: string): boolean {
  const text = body.trim();
  return (['welcome', 'checkin', 'reminder'] as const).some(
    (kind) => text === templatePlaceholderBody(kind, templateName),
  );
}

@Injectable()
export class WhatsAppTemplateCatalog {
  private readonly logger = new Logger(WhatsAppTemplateCatalog.name);
  private cache: WhatsAppTemplateSummary[] | null = null;
  private cachedAt = 0;
  private failedAt = 0;
  private loading: Promise<WhatsAppTemplateSummary[] | null> | null = null;

  constructor(@Inject(WhatsAppClient) private readonly client: WhatsAppClient) {}

  /**
   * Approved BODY text for a template name, or null when the catalog is
   * unreachable or holds no such template.
   */
  async textFor(name: string): Promise<string | null> {
    if (name.length === 0) return null;
    const list = await this.load();
    if (list === null) return null;

    const withBody = list.filter((t) => t.name === name && t.body !== null && t.body.length > 0);
    if (withBody.length === 0) return null;

    // APPROVED first: a PENDING copy is an edit under review and cannot be sent,
    // so it is not what a customer received. Falling back to any status keeps a
    // thread readable if Meta reports an unexpected one.
    const approved = withBody.filter((t) => t.status === 'APPROVED');
    const pool = approved.length > 0 ? approved : withBody;
    const language = process.env['WA_TEMPLATE_LANGUAGE'] ?? 'en';
    const exact = pool.find((t) => t.language === language);
    const prefixed = pool.find((t) => t.language.startsWith(language));
    return (exact ?? prefixed ?? pool[0]).body;
  }

  /** Fetch now, so a caller inside a transaction finds the cache already warm. */
  async warm(): Promise<void> {
    await this.load();
  }

  private async load(): Promise<WhatsAppTemplateSummary[] | null> {
    const now = Date.now();
    if (this.cache !== null && now - this.cachedAt < CACHE_TTL_MS) return this.cache;
    if (this.failedAt !== 0 && now - this.failedAt < FAILURE_BACKOFF_MS) return this.cache;
    if (this.loading !== null) return this.loading;

    const wabaId = process.env['WA_BUSINESS_ACCOUNT_ID'] ?? '';
    if (wabaId.length === 0) {
      this.failedAt = now;
      this.logger.warn('WA_BUSINESS_ACCOUNT_ID is unset - template copy unavailable');
      return this.cache;
    }

    this.loading = this.client
      .listTemplates(wabaId)
      .then((templates) => {
        this.cache = templates;
        this.cachedAt = Date.now();
        this.failedAt = 0;
        return templates;
      })
      .catch((error: unknown) => {
        this.failedAt = Date.now();
        this.logger.warn(`Template list unavailable, keeping placeholder text: ${String(error)}`);
        return this.cache;
      })
      .finally(() => {
        this.loading = null;
      });

    return this.loading;
  }
}
