// The import path between the CSV parser and the database (2026-12-11).
//
// packages/database/test/marketing-rls.test.ts already proves the INSERT lane the
// database allows. What it cannot prove is what the SERVICE does with a file: that
// a bad row does not stop the file, that the error says which line, that the owner
// is never taken from the file, that the cap holds, and that the campaign role
// cannot export the phone column.
//
// protects= importLeads and exportLeadsCsv
// fails_when= a rejected row aborts the whole file, a caught error loses its line
//             number, the caller's own id is passed as the owner, the 1,000-row cap
//             stops being enforced, or the export guard moves behind the query.
// no_claim= this uses a stubbed create() and a stubbed lane lookup, so it says
//             nothing about real SQL, RLS, or how the create path picks a
//           telecaller. Those live in the database suite.
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LeadsService } from './leads.service';

const ORG = 'ceid01lpfe1esm8jwsxid41k28';
const PROJECT = 'proj123456789012345678901';
const TEAM = 'team123456789012345678901';

type Actor = { sub: string; role: string; organizationId: string };

const marketing: Actor = { sub: 'user_marketing', role: 'MARKETING_MANAGER', organizationId: ORG };
const telecaller: Actor = { sub: 'user_tc', role: 'TELECALLER', organizationId: ORG };
const manager: Actor = { sub: 'user_mgr', role: 'MANAGER', organizationId: ORG };

function makeService(lanes: string[] = [TEAM]) {
  // One required constructor arg. The lane lookup is spied below, so the query is
  // never executed and the client is never touched.
  const service = new LeadsService({ $client: {} } as never);
  vi.spyOn(
    service as unknown as { projectTeamLanes: () => Promise<string[]> },
    'projectTeamLanes',
  ).mockResolvedValue(lanes);
  return service;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('importLeads', () => {
  it('creates a row per data line and reports the count', async () => {
    const service = makeService();
    const create = vi.spyOn(service, 'create').mockResolvedValue({ id: 'lead_1' } as never);

    const result = await service.importLeads(
      marketing as never,
      PROJECT,
      'name,phone\nAsha,9000000001\nRavi,9000000002\n',
    );

    expect(result).toEqual({ created: 2, skipped: 0, errors: [] });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('never takes the owner from the file', async () => {
    const service = makeService();
    const create = vi.spyOn(service, 'create').mockResolvedValue({ id: 'lead_1' } as never);

    await service.importLeads(
      marketing as never,
      PROJECT,
      'name,phone,ownerId,assignedOwnerId\nAsha,9000000001,user_tc,user_tc\n',
    );

    // The DTO handed to create() must carry the project and the lane, and no owner
    // field at all: RLS requires the owner to differ from the caller, and a file
    // that named its owner would be a way into someone else's queue.
    const dto = create.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(dto).toMatchObject({ projectId: PROJECT, teamId: TEAM, name: 'Asha' });
    expect(dto).not.toHaveProperty('assignedOwnerId');
    expect(dto).not.toHaveProperty('ownerId');
  });

  it('keeps going after a rejected row and says which line failed', async () => {
    const service = makeService();
    vi.spyOn(service, 'create')
      .mockResolvedValueOnce({ id: 'lead_1' } as never)
      .mockRejectedValueOnce(new Error('Phone is not a valid Indian mobile number'))
      .mockResolvedValueOnce({ id: 'lead_3' } as never);

    const result = await service.importLeads(
      marketing as never,
      PROJECT,
      'name,phone\nAsha,9000000001\nRavi,123\nSita,9000000003\n',
    );

    // The header is line 1, so the rejected row is line 3.
    expect(result).toEqual({
      created: 2,
      skipped: 1,
      errors: [{ line: 3, message: 'Phone is not a valid Indian mobile number' }],
    });
  });

  it('reports a row with no name or phone without calling create', async () => {
    const service = makeService();
    const create = vi.spyOn(service, 'create').mockResolvedValue({ id: 'lead_1' } as never);

    const result = await service.importLeads(
      marketing as never,
      PROJECT,
      'name,phone\n,9000000001\n',
    );

    expect(result).toEqual({
      created: 0,
      skipped: 1,
      errors: [{ line: 2, message: 'name and phone are both required' }],
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('maps a known source and falls back to OTHER for an unknown one', async () => {
    const service = makeService();
    const create = vi.spyOn(service, 'create').mockResolvedValue({ id: 'lead_1' } as never);

    await service.importLeads(
      marketing as never,
      PROJECT,
      'name,phone,source\nAsha,9000000001,referral\nRavi,9000000002,carrier-pigeon\n',
    );

    expect((create.mock.calls[0]?.[1] as Record<string, unknown>)['source']).toBe('REFERRAL');
    expect((create.mock.calls[1]?.[1] as Record<string, unknown>)['source']).toBe('OTHER');
  });

  it('refuses a file without the required columns', async () => {
    const service = makeService();
    await expect(service.importLeads(marketing as never, PROJECT, 'name\nAsha\n')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuses more rows than the cap instead of half importing them', async () => {
    const service = makeService();
    const create = vi.spyOn(service, 'create').mockResolvedValue({ id: 'lead_1' } as never);
    const rows = Array.from(
      { length: 1001 },
      (_unused, index) => `Person ${index},900000000${index}`,
    );

    await expect(
      service.importLeads(marketing as never, PROJECT, `name,phone\n${rows.join('\n')}\n`),
    ).rejects.toThrow(/Split it into files of 1000 or fewer/);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a project with no telecaller lane, once, before writing anything', async () => {
    const service = makeService([]);
    const create = vi.spyOn(service, 'create').mockResolvedValue({ id: 'lead_1' } as never);

    await expect(
      service.importLeads(marketing as never, PROJECT, 'name,phone\nAsha,9000000001\n'),
    ).rejects.toThrow(/no telecaller on any of its teams/);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a role without import rights', async () => {
    const service = makeService();
    await expect(
      service.importLeads(
        { sub: 'u', role: 'CUSTOMER', organizationId: ORG } as never,
        PROJECT,
        'name,phone\nA,9000000001\n',
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});

describe('exportLeadsCsv', () => {
  it('refuses the campaign role before touching the database', async () => {
    // The export carries the phone column, which is the one thing this role must
    // never hold. The guard has to run BEFORE the query, so a bug in the policy
    // layer cannot turn into a leaked file.
    const service = makeService();
    await expect(service.exportLeadsCsv(marketing as never, PROJECT)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('refuses a telecaller too: export is owner, admin and manager only', async () => {
    const service = makeService();
    await expect(service.exportLeadsCsv(telecaller as never, PROJECT)).rejects.toThrow(
      ForbiddenException,
    );
  });
});
