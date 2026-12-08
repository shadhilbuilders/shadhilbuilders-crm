// Template copy - the reader that turns a template NAME into the sentence the
// customer actually received.
//
// Pinned here: placeholder substitution, the approved/language preference, the
// one-fetch cache, and the degradation path (Meta unreachable -> null -> the
// caller keeps its placeholder). Nothing in this file may make a send fail.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  asStringMap,
  isTemplatePlaceholderBody,
  renderTemplateText,
  templateMessageBody,
  WhatsAppTemplateCatalog,
} from './template-catalog.service';
import type { WhatsAppClient, WhatsAppTemplateSummary } from './whatsapp.client';

const WELCOME = 'shadhil_welcome_enquiry';

function template(overrides: Partial<WhatsAppTemplateSummary> = {}): WhatsAppTemplateSummary {
  return {
    id: 'tpl-1',
    name: WELCOME,
    status: 'APPROVED',
    category: 'UTILITY',
    language: 'en',
    header: null,
    body: 'Hi {{1}}, thanks for reaching out to Shadhil Builders. Our team will call you shortly.',
    footer: null,
    buttonLabels: [],
    ...overrides,
  };
}

function makeCatalog(list: WhatsAppTemplateSummary[] | Error) {
  const listTemplates = vi.fn(async () => {
    if (list instanceof Error) throw list;
    return list;
  });
  const client = { listTemplates } as unknown as WhatsAppClient;
  return { catalog: new WhatsAppTemplateCatalog(client), listTemplates };
}

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env['WA_BUSINESS_ACCOUNT_ID'] = 'waba-1';
  process.env['WA_TEMPLATE_LANGUAGE'] = 'en';
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('renderTemplateText', () => {
  it('fills positional placeholders', () => {
    expect(
      renderTemplateText('Hi {{1}}, welcome to {{2}}.', { '1': 'Ravi', '2': 'Metro Heights' }),
    ).toBe('Hi Ravi, welcome to Metro Heights.');
  });

  it('fills named placeholders and tolerates spacing inside the braces', () => {
    expect(renderTemplateText('Plot {{ unit }} is ready', { unit: 'A-101' })).toBe(
      'Plot A-101 is ready',
    );
  });

  it('leaves a placeholder alone when no value was supplied', () => {
    // An empty string would read as "there is no site" in a message we cannot
    // retract, so the raw placeholder is the honest output.
    expect(renderTemplateText('Hi {{1}}, visit {{2}}', { '1': 'Ravi' })).toBe(
      'Hi Ravi, visit {{2}}',
    );
  });

  it('returns the text unchanged with no variables', () => {
    expect(renderTemplateText('Hi {{1}}', null)).toBe('Hi {{1}}');
  });
});

describe('asStringMap', () => {
  it('drops non-string values and rejects non-objects', () => {
    expect(asStringMap({ '1': 'Ravi', n: 3, nested: { a: 1 } })).toEqual({ '1': 'Ravi' });
    expect(asStringMap({ n: 3 })).toBeNull();
    expect(asStringMap(null)).toBeNull();
    expect(asStringMap(['a'])).toBeNull();
  });
});

describe('templateMessageBody', () => {
  it('renders the approved copy', () => {
    expect(templateMessageBody('Hi {{1}}!', { '1': 'Ravi' }, 'welcome', WELCOME)).toBe('Hi Ravi!');
  });

  it('falls back to the placeholder sentence when the copy is missing', () => {
    expect(templateMessageBody(null, { '1': 'Ravi' }, 'welcome', WELCOME)).toBe(
      `Welcome message sent (${WELCOME}).`,
    );
    expect(templateMessageBody('   ', { '1': 'Ravi' }, 'reminder', 'shadhil_visit_reminder')).toBe(
      'Site visit reminder sent to the customer (shadhil_visit_reminder).',
    );
  });
});

describe('isTemplatePlaceholderBody', () => {
  it('matches the three placeholder shapes only', () => {
    expect(isTemplatePlaceholderBody(WELCOME, `Welcome message sent (${WELCOME}).`)).toBe(true);
    expect(isTemplatePlaceholderBody('t', 'Site visit check-in sent (t).')).toBe(true);
    expect(isTemplatePlaceholderBody('t', 'Site visit reminder sent to the customer (t).')).toBe(
      true,
    );
    // A real message that happens to mention a send is never rewritten.
    expect(isTemplatePlaceholderBody(WELCOME, 'Welcome message sent, please call me back.')).toBe(
      false,
    );
    expect(isTemplatePlaceholderBody(WELCOME, 'Hi Ravi, thanks for reaching out.')).toBe(false);
  });
});

describe('WhatsAppTemplateCatalog', () => {
  it('returns the approved body for a name', async () => {
    const { catalog } = makeCatalog([template()]);
    expect(await catalog.textFor(WELCOME)).toContain('Hi {{1}}');
  });

  it('prefers APPROVED over a copy pending review', async () => {
    const { catalog } = makeCatalog([
      template({ id: 'new', status: 'PENDING', body: 'Draft copy' }),
      template({ id: 'live', status: 'APPROVED', body: 'Live copy' }),
    ]);
    expect(await catalog.textFor(WELCOME)).toBe('Live copy');
  });

  it('picks the configured language', async () => {
    process.env['WA_TEMPLATE_LANGUAGE'] = 'ta';
    const { catalog } = makeCatalog([
      template({ id: 'en', language: 'en', body: 'English copy' }),
      template({ id: 'ta', language: 'ta', body: 'Tamil copy' }),
    ]);
    expect(await catalog.textFor(WELCOME)).toBe('Tamil copy');
  });

  it('fetches Meta once for repeated lookups', async () => {
    const { catalog, listTemplates } = makeCatalog([template()]);
    await catalog.textFor(WELCOME);
    await catalog.textFor(WELCOME);
    await catalog.textFor('some_other_template');
    expect(listTemplates).toHaveBeenCalledTimes(1);
  });

  it('returns null for an unknown name or a template with no body', async () => {
    const { catalog } = makeCatalog([
      template({ name: 'other' }),
      template({ id: 'x', body: null }),
    ]);
    expect(await catalog.textFor(WELCOME)).toBeNull();
  });

  it('degrades to null when Meta fails, and does not retry on every call', async () => {
    const { catalog, listTemplates } = makeCatalog(new Error('graph is down'));
    expect(await catalog.textFor(WELCOME)).toBeNull();
    expect(await catalog.textFor(WELCOME)).toBeNull();
    expect(listTemplates).toHaveBeenCalledTimes(1);
  });

  it('returns null when the WABA id is unset', async () => {
    delete process.env['WA_BUSINESS_ACCOUNT_ID'];
    const { catalog, listTemplates } = makeCatalog([template()]);
    expect(await catalog.textFor(WELCOME)).toBeNull();
    expect(listTemplates).not.toHaveBeenCalled();
  });
});
