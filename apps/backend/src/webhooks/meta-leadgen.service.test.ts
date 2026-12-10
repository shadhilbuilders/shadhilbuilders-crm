// MetaLeadgenService + field mapping - unit tests (no DB).
//
// The DB-backed WhatsApp suite proves the RLS/withRlsContext path the dedup store
// rides on; here we exercise the leadgen logic itself with fakes so the tests are
// fast and deterministic: field mapping, dedup short-circuit, permanent vs
// retryable outcomes, and the exact DTO handed to PublicLeadsService.
import { BadRequestException } from '@nestjs/common';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicLeadsService } from '../public-leads/public-leads.service';

import {
  composeNotes,
  type ClaimResult,
  type FetchedLead,
  type LeadAttribution,
  type LeadFetcher,
  type LeadgenEventStore,
  mapLeadFields,
  MetaLeadgenService,
  parseBudgetBand,
} from './meta-leadgen.service';

const ORG = 'ceid01lpfe1esm8jwsxid41k28';

describe('mapLeadFields', () => {
  it('reads full_name, phone_number and email', () => {
    const mapped = mapLeadFields([
      { name: 'full_name', values: ['Aarav Menon'] },
      { name: 'phone_number', values: ['+91 98400 12345'] },
      { name: 'email', values: ['aarav@example.com'] },
    ]);
    expect(mapped.fullName).toBe('Aarav Menon');
    expect(mapped.phone).toBe('+91 98400 12345');
    expect(mapped.email).toBe('aarav@example.com');
    // No answers beyond identity: nothing to store, nothing to guess.
    expect(mapped.budget).toBeNull();
    expect(mapped.notes).toBe('');
  });

  it('composes first_name + last_name when there is no full_name', () => {
    const mapped = mapLeadFields([
      { name: 'first_name', values: ['Priya'] },
      { name: 'last_name', values: ['Nair'] },
      { name: 'phone', values: ['9876543210'] },
    ]);
    expect(mapped.fullName).toBe('Priya Nair');
    expect(mapped.phone).toBe('9876543210');
    expect(mapped.email).toBe('');
  });

  it('normalises field-name casing and spacing', () => {
    const mapped = mapLeadFields([{ name: 'Phone Number', values: ['9000000000'] }]);
    expect(mapped.phone).toBe('9000000000');
  });

  it('keeps every other answer in the notes, in form order', () => {
    // 2026-12-10: the real Meta form for Metro Heights asks budget, city, post
    // code and "would you like a site visit". All of it belongs on the lead.
    const mapped = mapLeadFields([
      { name: 'full_name', values: ['Ravi'] },
      { name: 'phone_number', values: ['9111111111'] },
      { name: 'email', values: ['ravi@example.com'] },
      { name: 'city', values: ['Chennai'] },
      { name: 'post_code', values: ['600045'] },
      {
        name: 'Would you like to schedule a site visit?',
        values: ['Yes, please call me first'],
      },
    ]);
    expect(mapped.notes).toBe(
      [
        'City: Chennai',
        'Post code: 600045',
        'Would you like to schedule a site visit?: Yes, please call me first',
      ].join('\n'),
    );
  });

  it('maps the budget answer onto a band and keeps the wording in the notes', () => {
    const mapped = mapLeadFields([
      { name: 'full_name', values: ['Ravi'] },
      { name: 'phone_number', values: ['9111111111'] },
      { name: 'What is your preferred budget?', values: ['₹1.30 Cr – ₹1.50 Cr'] },
    ]);
    expect(mapped.budget).toBe('FROM_1CR_TO_2CR');
    // The exact option the buyer picked stays readable: a band is coarse.
    expect(mapped.notes).toBe('What is your preferred budget?: ₹1.30 Cr – ₹1.50 Cr');
  });

  it('clips notes at the 2,000-character column limit', () => {
    const mapped = mapLeadFields([
      { name: 'full_name', values: ['Ravi'] },
      { name: 'phone_number', values: ['9111111111'] },
      { name: 'long_answer', values: ['x'.repeat(3000)] },
    ]);
    expect(mapped.notes.length).toBe(2000);
  });
});

describe('parseBudgetBand', () => {
  it.each([
    ['₹1.30 Cr – ₹1.50 Cr', 'FROM_1CR_TO_2CR'],
    ['1.50 Cr – ₹2 Cr', 'FROM_1CR_TO_2CR'],
    ['₹2 Cr – ₹5 Cr', 'FROM_2CR_TO_5CR'],
    ['50 lakh – 1 Cr', 'FROM_50L_TO_1CR'],
    ['₹60L - ₹80L', 'FROM_50L_TO_1CR'],
    ['Under ₹50 lakh', 'UNDER_50L'],
    ['Above 5 Cr', 'ABOVE_5CR'],
    ['₹2.5 crore', 'FROM_2CR_TO_5CR'],
    ['Not decided yet', 'NOT_DECIDED'],
  ])('reads %s as %s', (answer, expected) => {
    expect(parseBudgetBand(answer)).toBe(expected);
  });

  it('returns null for an answer with no number and no "undecided" wording', () => {
    // null means "we do not know"; NOT_DECIDED means the buyer said so.
    expect(parseBudgetBand('')).toBeNull();
    expect(parseBudgetBand('Call me to discuss')).toBeNull();
  });
});

describe('composeNotes', () => {
  it('puts attribution first, then the form answers', () => {
    expect(
      composeNotes(
        { campaignName: 'Metro Heights', formId: 'form_1', formName: 'Enquiry' },
        'City: Chennai',
      ),
    ).toBe('Meta campaign: Metro Heights\nMeta form: Enquiry (form_1)\nCity: Chennai');
  });

  it('falls back to the id when a name could not be resolved', () => {
    expect(composeNotes({ campaignId: 'cmp_1' }, '')).toBe('Meta campaign: cmp_1');
  });

  it('returns the form answers alone when there is no attribution', () => {
    expect(composeNotes(undefined, 'City: Chennai')).toBe('City: Chennai');
  });
});

// ── Service wiring with fakes ────────────────────────────────────────
class FakeStore implements LeadgenEventStore {
  public claims: string[] = [];
  public done: string[] = [];
  public errors: Array<{ id: string; error: string; retryable: boolean }> = [];
  constructor(private readonly initial: ClaimResult = 'new') {}
  async claim(_org: string, externalId: string): Promise<ClaimResult> {
    this.claims.push(externalId);
    return this.initial;
  }
  async markDone(_org: string, externalId: string): Promise<void> {
    this.done.push(externalId);
  }
  async markError(
    _org: string,
    externalId: string,
    error: string,
    retryable: boolean,
  ): Promise<void> {
    this.errors.push({ id: externalId, error, retryable });
  }
}

function fakeFetcher(
  fn: (id: string) => Promise<FetchedLead>,
  attribution?: (lead: FetchedLead) => Promise<LeadAttribution>,
): LeadFetcher {
  return attribution === undefined
    ? { fetchLead: fn }
    : { fetchLead: fn, fetchAttribution: attribution };
}

function fakeLeads(): { service: PublicLeadsService; createLead: ReturnType<typeof vi.fn> } {
  const createLead = vi.fn();
  return { service: { createLead } as unknown as PublicLeadsService, createLead };
}

describe('MetaLeadgenService.handle', () => {
  const savedOrg = process.env['PUBLIC_ORG_ID'];
  const savedSlug = process.env['FB_LEADGEN_PROJECT_SLUG'];
  const savedPage = process.env['FB_PAGE_ID'];

  beforeEach(() => {
    process.env['PUBLIC_ORG_ID'] = ORG;
    delete process.env['FB_LEADGEN_PROJECT_SLUG'];
    delete process.env['FB_PAGE_ID'];
  });

  afterAll(() => {
    if (savedOrg === undefined) delete process.env['PUBLIC_ORG_ID'];
    else process.env['PUBLIC_ORG_ID'] = savedOrg;
    if (savedSlug === undefined) delete process.env['FB_LEADGEN_PROJECT_SLUG'];
    else process.env['FB_LEADGEN_PROJECT_SLUG'] = savedSlug;
    if (savedPage === undefined) delete process.env['FB_PAGE_ID'];
    else process.env['FB_PAGE_ID'] = savedPage;
  });

  it('fetches, maps and creates a lead with the META_AD source', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockResolvedValue({ ok: true, id: 'lead_1', state: 'NEW' });
    const fetcher = fakeFetcher(async () => ({
      id: 'lg_1',
      field_data: [
        { name: 'full_name', values: ['Aarav Menon'] },
        { name: 'phone_number', values: ['+91 98400 12345'] },
        { name: 'email', values: ['aarav@example.com'] },
      ],
    }));

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_1', page_id: 'p1' });

    expect(outcome).toEqual({ status: 'created', leadId: 'lead_1' });
    expect(createLead).toHaveBeenCalledWith({
      fullName: 'Aarav Menon',
      phone: '+91 98400 12345',
      email: 'aarav@example.com',
      source: 'META_AD',
      projectSlug: undefined,
    });
    expect(store.done).toContain('lg_1');
  });

  it('records the campaign and form the lead came from (2026-12-10)', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockResolvedValue({ ok: true, id: 'lead_3', state: 'NEW' });
    const fetcher = fakeFetcher(
      async () => ({
        id: 'lg_3',
        form_id: 'form_77',
        campaign_id: 'cmp_9',
        adset_id: 'adset_5',
        ad_id: 'ad_4',
        field_data: [
          { name: 'full_name', values: ['Meera'] },
          { name: 'phone_number', values: ['9222222222'] },
        ],
      }),
      async () => ({
        campaignId: 'cmp_9',
        campaignName: 'Metro Heights - 5BHK Villas - Chennai',
        adsetName: 'Mudichur - 25-45',
        adName: 'Villa walkthrough reel',
        formId: 'form_77',
        formName: 'Metro Heights enquiry',
      }),
    );

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_3', form_id: 'form_77' });

    expect(outcome).toEqual({ status: 'created', leadId: 'lead_3' });
    expect(createLead.mock.calls[0]![0].message).toBe(
      [
        'Meta campaign: Metro Heights - 5BHK Villas - Chennai (cmp_9)',
        'Meta ad set: Mudichur - 25-45',
        'Meta ad: Villa walkthrough reel',
        'Meta form: Metro Heights enquiry (form_77)',
      ].join('\n'),
    );
  });

  it('still creates the lead when the attribution lookup fails', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockResolvedValue({ ok: true, id: 'lead_4', state: 'NEW' });
    const fetcher = fakeFetcher(
      async () => ({
        id: 'lg_4',
        form_id: 'form_88',
        field_data: [
          { name: 'full_name', values: ['Kiran'] },
          { name: 'phone_number', values: ['9333333333'] },
        ],
      }),
      async () => {
        throw new Error('(#10) ads_read permission missing');
      },
    );

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_4' });

    expect(outcome).toEqual({ status: 'created', leadId: 'lead_4' });
    // No attribution lines, and no invented ones: the form id alone is still a
    // fact the lead carries.
    expect(createLead.mock.calls[0]![0].message).toBeUndefined();
  });

  it('threads FB_LEADGEN_PROJECT_SLUG into the create DTO', async () => {
    process.env['FB_LEADGEN_PROJECT_SLUG'] = 'green-court';
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockResolvedValue({ ok: true, id: 'lead_2', state: 'NEW' });
    const fetcher = fakeFetcher(async () => ({
      id: 'lg_2',
      field_data: [
        { name: 'full_name', values: ['Ravi'] },
        { name: 'phone_number', values: ['9111111111'] },
      ],
    }));

    const svc = new MetaLeadgenService(service, store, fetcher);
    await svc.handle({ leadgen_id: 'lg_2' });
    expect(createLead).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'META_AD', projectSlug: 'green-court' }),
    );
  });

  it('short-circuits an already-processed leadgen_id without touching Graph or leads', async () => {
    const store = new FakeStore('processed');
    const { service, createLead } = fakeLeads();
    const fetchLead = vi.fn();
    const svc = new MetaLeadgenService(service, store, fakeFetcher(fetchLead));

    const outcome = await svc.handle({ leadgen_id: 'lg_seen' });
    expect(outcome).toEqual({ status: 'duplicate' });
    expect(fetchLead).not.toHaveBeenCalled();
    expect(createLead).not.toHaveBeenCalled();
  });

  it('rejects a lead with no phone, marking the event processed (no metadata retry)', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    const fetcher = fakeFetcher(async () => ({
      id: 'lg_3',
      field_data: [
        { name: 'full_name', values: ['NoPhone'] },
        { name: 'email', values: ['x@example.com'] },
      ],
    }));

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_3' });

    expect(outcome.status).toBe('rejected');
    expect(createLead).not.toHaveBeenCalled();
    expect(store.errors.at(-1)?.retryable).toBe(false);
  });

  it('returns retry (and leaves the event pending) when the Graph fetch fails', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    const fetcher = fakeFetcher(async () => {
      throw new Error('graph timeout');
    });

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_4' });

    expect(outcome.status).toBe('retry');
    expect(createLead).not.toHaveBeenCalled();
    expect(store.errors.at(-1)?.retryable).toBe(true);
  });

  it('treats a 4xx from createLead as permanent (rejected, not retried)', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockRejectedValue(new BadRequestException('Please enter a valid phone number'));
    const fetcher = fakeFetcher(async () => ({
      id: 'lg_5',
      field_data: [
        { name: 'full_name', values: ['Bad'] },
        { name: 'phone_number', values: ['abcdefg123'] },
      ],
    }));

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_5' });
    expect(outcome.status).toBe('rejected');
    // The reason carries Nest's real 400 message, not the generic
    // "Bad Request Exception", so the failure is diagnosable from logs.
    expect(outcome).toMatchObject({ reason: 'Please enter a valid phone number' });
    expect(store.errors.at(-1)?.retryable).toBe(false);
  });

  it('treats an unexpected 5xx-style failure as retryable', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockRejectedValue(new Error('connection reset'));
    const fetcher = fakeFetcher(async () => ({
      id: 'lg_6',
      field_data: [
        { name: 'full_name', values: ['Flaky'] },
        { name: 'phone_number', values: ['9222222222'] },
      ],
    }));

    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 'lg_6' });
    expect(outcome.status).toBe('retry');
    expect(store.errors.at(-1)?.retryable).toBe(true);
  });

  it('ignores a change with no leadgen_id', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    const svc = new MetaLeadgenService(
      service,
      store,
      fakeFetcher(async () => ({ id: 'x' })),
    );
    const outcome = await svc.handle({ page_id: 'p1' });
    expect(outcome.status).toBe('ignored');
    expect(createLead).not.toHaveBeenCalled();
  });

  it('accepts a numeric leadgen_id (JSON numbers arrive in some payloads)', async () => {
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    createLead.mockResolvedValue({ ok: true, id: 'lead_9', state: 'NEW' });
    const fetcher = fakeFetcher(async () => ({
      id: '123123123',
      field_data: [
        { name: 'full_name', values: ['Numeric Id'] },
        { name: 'phone_number', values: ['9333333333'] },
      ],
    }));
    const svc = new MetaLeadgenService(service, store, fetcher);
    const outcome = await svc.handle({ leadgen_id: 123123123, page_id: 153125381133 });
    expect(outcome).toEqual({ status: 'created', leadId: 'lead_9' });
    expect(store.claims).toContain('123123123');
  });

  it('ignores a change from a non-configured Page', async () => {
    process.env['FB_PAGE_ID'] = 'page_allowed';
    const store = new FakeStore();
    const { service, createLead } = fakeLeads();
    const svc = new MetaLeadgenService(
      service,
      store,
      fakeFetcher(async () => ({ id: 'x' })),
    );
    const outcome = await svc.handle({ leadgen_id: 'lg_7', page_id: 'page_other' });
    expect(outcome.status).toBe('ignored');
    expect(createLead).not.toHaveBeenCalled();
  });
});
