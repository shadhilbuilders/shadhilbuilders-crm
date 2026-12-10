// WhatsAppInboundLeadService (2026-12-10).
//
// The service is thin on purpose: it hands the work to PublicLeadsService, which
// already owns project resolution, source normalisation and the assignment
// engine. What is worth pinning here is the CONTRACT it passes down - the name
// the owner asked for, the source token, the project override, and the fact that
// a failed create returns null instead of throwing into the webhook.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PublicLeadsService } from '../public-leads/public-leads.service';

import { WhatsAppInboundLeadService } from './whatsapp-inbound-lead.service';

function makeService(result: () => Promise<{ ok: true; id: string; state: string }>) {
  const createLead = vi.fn(result);
  const service = new WhatsAppInboundLeadService({
    createLead,
  } as unknown as PublicLeadsService);
  return { service, createLead };
}

describe('WhatsAppInboundLeadService', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("creates a lead named 'New User' with the WhatsApp source", async () => {
    // Deterministic: whatever the shell carries must not pick the project.
    vi.stubEnv('WA_INBOUND_PROJECT_SLUG', '');
    const { service, createLead } = makeService(async () => ({
      ok: true,
      id: 'lead_1',
      state: 'NEW',
    }));

    const id = await service.ensureLead({ phoneE164: '919445450410' });

    expect(id).toBe('lead_1');
    expect(createLead).toHaveBeenCalledTimes(1);
    expect(createLead).toHaveBeenCalledWith({
      fullName: 'New User',
      phone: '919445450410',
      source: 'WHATSAPP',
      projectSlug: undefined,
      message: undefined,
    });
  });

  it("keeps the sender's WhatsApp name in the notes, not in the lead name", async () => {
    const { service, createLead } = makeService(async () => ({
      ok: true,
      id: 'lead_2',
      state: 'NEW',
    }));

    await service.ensureLead({ phoneE164: '919445450410', profileName: '  Acme Interiors ' });

    expect(createLead).toHaveBeenCalledWith(
      expect.objectContaining({
        fullName: 'New User',
        message: 'WhatsApp profile name: Acme Interiors (from their WhatsApp account)',
      }),
    );
  });

  it('routes to the configured project when WA_INBOUND_PROJECT_SLUG is set', async () => {
    vi.stubEnv('WA_INBOUND_PROJECT_SLUG', 'shadhil-metro-heights');
    const { service, createLead } = makeService(async () => ({
      ok: true,
      id: 'lead_3',
      state: 'NEW',
    }));

    await service.ensureLead({ phoneE164: '919445450410' });

    expect(createLead).toHaveBeenCalledWith(
      expect.objectContaining({ projectSlug: 'shadhil-metro-heights' }),
    );
  });

  it('returns null when the create fails, so the webhook keeps the message', async () => {
    const { service } = makeService(async () => {
      throw new Error('No project for this lead');
    });

    await expect(service.ensureLead({ phoneE164: '919445450410' })).resolves.toBeNull();
  });
});
