// The shared FreJun account and who holds it (T-FREJUN-ROTA, 2026-12-12).
//
// Value: protects=one paid FreJun account serves the whole office, and the CRM
// never claims a vendor transfer it cannot make; fails_when=a personal agent id
// loses to the shared seat, marking someone on duty touches the vendor at all,
// or the account is handed over mid-call.
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The RLS policy itself is proven against real Postgres in the *.db.test.ts
// suites; here the subject is the rules, so the context wrapper is a passthrough
// (same approach as frejun-credentials.service.test.ts).
const h = vi.hoisted(() => ({ tx: {} as Record<string, unknown> }));

vi.mock('@shadhil/database', () => ({
  withRlsContext: async (_prisma: unknown, _ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn(h.tx),
  rlsContextFrom: () => ({ userId: 'admin1', role: 'ADMIN', organizationId: 'org1' }),
}));

import { FrejunSeatService } from './frejun-seat.service';

const ADMIN = {
  sub: 'admin1',
  role: 'ADMIN',
  organizationId: 'org1',
  email: 'admin@shadhilbuilders.in',
} as never;
const TELECALLER = {
  sub: 'u1',
  role: 'TELECALLER',
  organizationId: 'org1',
  email: 'bala@shadhilbuilders.in',
} as never;

const ORG_CONFIGURED = {
  telephonySeatAgentId: '50aVB9g',
  telephonySeatEmail: 'contact@shadhilbuilders.in',
  telephonyDutyUserId: null as string | null,
  telephonyDutyMarkedAt: null as Date | null,
  telephonyDutyUser: null as { name: string; phone: string | null } | null,
};

const DUTY_USER = {
  id: 'u2',
  name: 'Priya',
  phone: '9445321010',
  deletedAt: null,
  frejunAgentId: null,
};

function harness(
  org: Record<string, unknown> | null,
  users: Record<string, unknown>[] = [],
  options: { busy?: boolean; unprovisioned?: number } = {},
) {
  const auditCreate = vi.fn(async () => undefined);
  const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    telephonySeatAgentId: '50aVB9g',
    telephonySeatEmail: 'contact@shadhilbuilders.in',
    telephonyDutyUserId: data['telephonyDutyUserId'],
    telephonyDutyMarkedAt: data['telephonyDutyMarkedAt'],
    telephonyDutyUser: { name: 'Priya', phone: '9445321010' },
  }));
  const orgFindUnique = vi.fn(async () => org);
  const userFindUnique = vi.fn(async ({ where }: { where: { id: string } }) => {
    if (where.id === 'admin1') return { frejunAgentId: null };
    return users.find((u) => u['id'] === where.id) ?? null;
  });
  const userCount = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
    String(JSON.stringify(where)).includes('"not"') ? (options.unprovisioned ?? 0) : 1,
  );
  const callFindFirst = vi.fn(async () => (options.busy === true ? { id: 'call1' } : null));

  h.tx = {
    organization: { findUnique: orgFindUnique, update },
    user: { findUnique: userFindUnique, count: userCount },
    call: { findFirst: callFindFirst },
    auditLog: { create: auditCreate },
  };

  // The service takes PrismaService by injection; only $client is touched.
  // A second constructor dependency would mean it had gone back to writing the
  // seat at the vendor, which is exactly what this design removed.
  const service = new FrejunSeatService({ $client: {} } as never);
  return { service, update, auditCreate };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveAgentId', () => {
  it('uses the personal agent id when the user has one', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ id: 'u1', frejunAgentId: 'personal-1' }]);
    await expect(service.resolveAgentId(TELECALLER)).resolves.toEqual({
      agentId: 'personal-1',
      shared: false,
    });
  });

  it('falls back to the shared seat when the user has none', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ id: 'u1', frejunAgentId: null }]);
    await expect(service.resolveAgentId(TELECALLER)).resolves.toEqual({
      agentId: '50aVB9g',
      shared: true,
    });
  });

  it('reports nothing when neither exists, so placement can refuse clearly', async () => {
    const { service } = harness({ ...ORG_CONFIGURED, telephonySeatAgentId: null }, [
      { id: 'u1', frejunAgentId: null },
    ]);
    await expect(service.resolveAgentId(TELECALLER)).resolves.toMatchObject({ agentId: null });
  });
});

describe('setDuty', () => {
  it('records who holds the account, marks it, and audits it', async () => {
    const { service, update, auditCreate } = harness(ORG_CONFIGURED, [DUTY_USER]);

    const state = await service.setDuty(ADMIN, 'u2');

    expect(update).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'organization.telephony_duty_update',
          after: { telephonyDutyUserId: 'u2' },
        }),
      }),
    );
    expect(state.dutyUserId).toBe('u2');
    expect(state.markedAt).not.toBeNull();
  });

  it('needs no saved phone: the FreJun login routes the call, not a mobile', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ ...DUTY_USER, phone: null }]);
    await expect(service.setDuty(ADMIN, 'u2')).resolves.toMatchObject({ dutyUserId: 'u2' });
  });

  it('refuses while a call is in progress', async () => {
    const { service, update } = harness(ORG_CONFIGURED, [DUTY_USER], { busy: true });
    await expect(service.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: { code: 'CALL_IN_PROGRESS' },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses when no shared account is configured', async () => {
    const { service } = harness({ ...ORG_CONFIGURED, telephonySeatAgentId: null }, [DUTY_USER]);
    await expect(service.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: { code: 'TELEPHONY_SEAT_NOT_CONFIGURED' },
    });
  });

  it('refuses a person who is not an active member', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ ...DUTY_USER, deletedAt: new Date() }]);
    await expect(service.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: { code: 'DUTY_USER_NOT_FOUND' },
    });
  });

  it('refuses a telecaller, with a sentence naming who can fix it', async () => {
    const { service, update } = harness(ORG_CONFIGURED, [DUTY_USER]);
    await expect(service.setDuty(TELECALLER, 'u2')).rejects.toMatchObject({
      message:
        'Only an organization admin or owner can change who is on duty. Ask an admin to make this change.',
    });
    expect(update).not.toHaveBeenCalled();
  });
});

describe('state', () => {
  it('reports the shared account as in use while someone still lacks an agent id', async () => {
    const { service } = harness(
      {
        ...ORG_CONFIGURED,
        telephonyDutyUserId: 'u2',
        telephonyDutyUser: { name: 'Priya', phone: null },
      },
      [DUTY_USER],
      { unprovisioned: 2 },
    );
    const state = await service.state(ADMIN);
    expect(state.sharedSeatInUse).toBe(true);
    expect(state.dutyUserName).toBe('Priya');
  });

  it('reports an empty state when the org row is missing', async () => {
    const { service } = harness(null);
    await expect(service.state(ADMIN)).resolves.toMatchObject({
      dutyUserId: null,
      markedAt: null,
      sharedSeatInUse: false,
    });
  });
});
