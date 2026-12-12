// The shared seat's rota (T-FREJUN-ROTA, 2026-12-12).
//
// Value: protects=one FreJun seat can serve the office without a second seat
// being bought, and the CRM never claims a rota the vendor did not accept;
// fails_when=a personal agent id loses to the shared seat, the rota is saved
// after a provider refusal, or a second telecaller is allowed onto a line that
// is already in a call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The RLS policy itself is proven against real Postgres in the *.db.test.ts
// suites; here the subject is the rota's rules, so the context wrapper is a
// passthrough (same approach as frejun-credentials.service.test.ts).
const h = vi.hoisted(() => ({ tx: {} as Record<string, unknown> }));

vi.mock('@shadhil/database', () => ({
  withRlsContext: async (_prisma: unknown, _ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn(h.tx),
  rlsContextFrom: () => ({ userId: 'u1', role: 'ADMIN', organizationId: 'org1' }),
}));

import { TelephonyError } from './telephony.provider';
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

/** A fake provider whose seat write can be made to fail on demand. */
function provider(fail: Error | null = null) {
  const updateSeat = vi.fn(async () => {
    if (fail !== null) throw fail;
  });
  return { updateSeat, startCall: vi.fn(), fetchRecordingUrl: vi.fn(), parseEvent: vi.fn() };
}

type Org = Record<string, unknown>;

function harness(org: Org | null, users: Record<string, unknown>[] = []) {
  const auditCreate = vi.fn(async () => undefined);
  const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    telephonySeatAgentId: '50aVB9g',
    telephonySeatEmail: 'contact@shadhilbuilders.in',
    telephonyDutyUserId: data['telephonyDutyUserId'],
    telephonyDutySyncedAt: data['telephonyDutySyncedAt'],
    telephonyDutyUser: { name: 'Priya', phone: '+919****3210' },
  }));
  const orgFindUnique = vi.fn(async () => org);
  const userFindUnique = vi.fn(async ({ where }: { where: { id: string } }) => {
    if (where.id === 'admin1') return { frejunAgentId: null };
    return users.find((u) => u['id'] === where.id) ?? null;
  });
  const userCount = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
    String(JSON.stringify(where)).includes('"not"') ? 2 : 1,
  );
  const callFindFirst = vi.fn(async () => null);

  h.tx = {
    organization: { findUnique: orgFindUnique, update },
    user: { findUnique: userFindUnique, count: userCount },
    call: { findFirst: callFindFirst },
    auditLog: { create: auditCreate },
  };

  const p = provider();
  const service = new FrejunSeatService({ $client: {} } as never, p as never);
  return { service, provider: p, update, auditCreate, callFindFirst, userCount };
}

const ORG_CONFIGURED = {
  telephonySeatAgentId: '50aVB9g',
  telephonySeatEmail: 'contact@shadhilbuilders.in',
  telephonyDutyUserId: null,
  telephonyDutySyncedAt: null,
  telephonyDutyUser: null,
};

const DUTY_USER = {
  id: 'u2',
  name: 'Priya',
  phone: '9445321010',
  deletedAt: null,
  frejunAgentId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveAgentId', () => {
  it('uses the personal agent id when the user has one', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ id: 'u1', frejunAgentId: 'personal-1' }]);
    const resolved = await service.resolveAgentId(TELECALLER);
    expect(resolved).toEqual({ agentId: 'personal-1', shared: false });
  });

  it('falls back to the shared seat when the user has none', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ id: 'u1', frejunAgentId: null }]);
    const resolved = await service.resolveAgentId(TELECALLER);
    expect(resolved).toEqual({ agentId: '50aVB9g', shared: true });
  });

  it('reports nothing when neither exists, so placement can refuse clearly', async () => {
    const { service } = harness({ ...ORG_CONFIGURED, telephonySeatAgentId: null }, [
      { id: 'u1', frejunAgentId: null },
    ]);
    const resolved = await service.resolveAgentId(TELECALLER);
    expect(resolved.agentId).toBeNull();
  });
});

describe('setDuty', () => {
  it('tells the provider first, then saves the rota and audits it', async () => {
    const { service, provider, update, auditCreate } = harness(ORG_CONFIGURED, [DUTY_USER]);
    const state = await service.setDuty(ADMIN, 'u2');

    expect(provider.updateSeat).toHaveBeenCalledWith({
      email: 'contact@shadhilbuilders.in',
      // The CRM stores bare digits in places; the seat needs E.164.
      number: '+919445321010',
      // Stays on: FreJun refuses placement on INR plans without it, so a
      // transfer must never switch it off.
      browserCalls: true,
    });
    expect(update).toHaveBeenCalled();
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'organization.telephony_duty_update' }),
      }),
    );
    expect(state.dutyUserId).toBe('u2');
    expect(state.syncedAt).not.toBeNull();
  });

  it('saves nothing when the provider refuses, and passes its words through', async () => {
    const { service, update } = harness(ORG_CONFIGURED, [DUTY_USER]);
    const p = provider(
      new TelephonyError(
        'PROVIDER_REJECTED',
        'Seat unavailable',
        400,
        'This number is on a DNC list',
      ),
    );
    const svc = new FrejunSeatService({ $client: {} } as never, p as never);

    await expect(svc.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: {
        code: 'TELEPHONY_SEAT_PROVIDER_REJECTED',
        message: 'This number is on a DNC list',
      },
    });
    // The rota row must not move: the CRM cannot claim a ring the vendor refused.
    expect(update).not.toHaveBeenCalled();
    void service;
  });

  it('refuses while a call is in progress', async () => {
    const { service, callFindFirst } = harness(ORG_CONFIGURED, [DUTY_USER]);
    callFindFirst.mockResolvedValueOnce({ id: 'call-1' } as never);
    await expect(service.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: { code: 'CALL_IN_PROGRESS' },
    });
  });

  it('refuses a duty user without a saved mobile', async () => {
    const { service } = harness(ORG_CONFIGURED, [{ ...DUTY_USER, phone: null }]);
    await expect(service.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: { code: 'DUTY_USER_HAS_NO_PHONE' },
    });
  });

  it('refuses when no shared seat is configured', async () => {
    const { service } = harness({ ...ORG_CONFIGURED, telephonySeatAgentId: null }, [DUTY_USER]);
    await expect(service.setDuty(ADMIN, 'u2')).rejects.toMatchObject({
      response: { code: 'TELEPHONY_SEAT_NOT_CONFIGURED' },
    });
  });

  it('refuses a telecaller: handing the line over is an admin action', async () => {
    const { service } = harness(ORG_CONFIGURED, [DUTY_USER]);
    await expect(service.setDuty(TELECALLER, 'u2')).rejects.toBeInstanceOf(Error);
  });
});

describe('state', () => {
  it('reports the shared seat as in use while someone still lacks an agent id', async () => {
    const { service } = harness(
      {
        ...ORG_CONFIGURED,
        telephonyDutyUserId: 'u2',
        telephonyDutyUser: { name: 'Priya', phone: '9445321010' },
      },
      [DUTY_USER],
    );
    const state = await service.state(ADMIN);
    expect(state.sharedSeatInUse).toBe(true);
    expect(state.dutyUserName).toBe('Priya');
  });
});
