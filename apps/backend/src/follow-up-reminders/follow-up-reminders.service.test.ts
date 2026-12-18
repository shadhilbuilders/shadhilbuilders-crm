// Follow-up reminder cron tests (owner, 2026-12-18).
//
// The cron's whole job is a promise: page the lead owner AND the team manager when a
// call-back comes due, exactly once. So the four things pinned here are the four ways
// that promise can break:
//
//   1. the audience is both people (and nobody else),
//   2. a de-activated manager is never paged,
//   3. the claim makes a second tick silent,
//   4. a reminder more than a day late is dropped instead of paging someone about
//      yesterday's 6pm.
//
// The service is driven directly through `tick(now)`; the @Cron wrapper and the Redis
// lock are the safety shell around it (same shape as visit-reminders, whose lease
// behaviour is already pinned there).
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { FollowUpRemindersService, formatFollowUpWhen } from './follow-up-reminders.service';

type LeadRow = {
  id: string;
  name: string;
  phone: string;
  state: string;
  organizationId: string;
  projectId: string;
  ownerId: string;
  teamId: string | null;
  followUpAt: Date;
};

type MockDb = {
  lead: {
    findMany: Mock<(args: unknown) => Promise<LeadRow[]>>;
    updateMany: Mock<(args: unknown) => Promise<{ count: number }>>;
  };
  team: { findFirst: Mock<(args: unknown) => Promise<{ managerId: string | null } | null>> };
  user: {
    findMany: Mock<
      (args: unknown) => Promise<Array<{ id: string }>> | Array<{ id: string; name: string }>
    >;
  };
  notification: { create: Mock<(args: unknown) => Promise<Record<string, unknown>>> };
  auditLog: { create: Mock<(args: unknown) => Promise<Record<string, unknown>>> };
};

const ORG = 'org-1';

/** The lead row the cron selects, plus the people around it. */
function makeDb(opts: {
  lead: Partial<LeadRow> & { id: string };
  managerId?: string | null;
  liveUserIds?: string[];
}): MockDb {
  const row: LeadRow = {
    name: 'Asha',
    phone: '9000000000',
    state: 'CALL_BACK',
    organizationId: ORG,
    projectId: 'project-1',
    ownerId: 'owner-1',
    teamId: 'team-1',
    followUpAt: new Date('2026-12-18T12:30:00.000Z'),
    ...opts.lead,
  };
  return {
    lead: {
      findMany: vi.fn(async () => [row]),
      // The claim: succeeds only while the stamp is null, which is what makes a
      // second tick silent.
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    team: {
      findFirst: vi.fn(async () => ({ managerId: opts.managerId ?? 'mgr-1' })),
    },
    user: {
      findMany: vi.fn(async () => (opts.liveUserIds ?? ['owner-1', 'mgr-1']).map((id) => ({ id }))),
    },
    notification: { create: vi.fn(async (args: unknown) => ({ id: 'n1', ...(args as object) })) },
    auditLog: { create: vi.fn(async () => ({ id: 'a1' })) },
  };
}

const emitted: Array<{ to: string; type: string; leadId?: string }> = [];

function makeService(db: MockDb): FollowUpRemindersService {
  const notifications = {
    emit: vi.fn(async (sub: string, payload: { type: string; leadId?: string }) => {
      emitted.push({ to: sub, type: payload.type, leadId: payload.leadId });
      return { id: 'n1' };
    }),
  };
  const redis = {
    acquireLock: vi.fn(async () => true),
    renewLease: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  };
  const prisma = { $client: db };
  return new FollowUpRemindersService(prisma as never, redis as never, notifications as never);
}

vi.mock('../common/cron-orgs', () => ({
  // One organization, one context - the per-org fan-out is overdue-alerts' job and is
  // already pinned there.
  forEachOrganization: vi.fn(
    async (
      _client: unknown,
      _logger: unknown,
      _label: string,
      fn: (ctx: { userId: string; role: 'CRON_SERVICE'; organizationId: string }) => Promise<void>,
    ) => {
      await fn({ userId: 'cron', role: 'CRON_SERVICE', organizationId: 'org-1' });
    },
  ),
}));

vi.mock('@shadhil/database', () => ({
  withRlsContext: vi.fn(async (_client: unknown, _ctx: unknown, fn: (tx: unknown) => unknown) =>
    fn(dbCapture.current),
  ),
}));

const dbCapture: { current: MockDb | undefined } = { current: undefined };

describe('FollowUpRemindersService', () => {
  beforeEach(() => {
    emitted.length = 0;
  });

  it('pages the lead owner AND the team manager', async () => {
    const db = makeDb({ lead: { id: 'lead-1' } });
    dbCapture.current = db;

    const sent = await makeService(db).tick(new Date('2026-12-18T12:31:00.000Z'));

    expect(sent).toBe(1);
    // Both people, and only one call each: the promise is "tell the owner and the
    // manager", not "tell the branch".
    expect(emitted.map((e) => e.to).sort()).toEqual(['mgr-1', 'owner-1']);
    expect(emitted.every((e) => e.type === 'lead.follow_up.due')).toBe(true);
    expect(emitted.every((e) => e.leadId === 'lead-1')).toBe(true);
  });

  it('claims the row before paging, so a second tick is silent', async () => {
    const db = makeDb({ lead: { id: 'lead-1' } });
    dbCapture.current = db;
    // Second tick finds nothing to claim - the same response the database gives once
    // `followUpNotifiedAt` is set.
    (db.lead.updateMany as Mock).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({
      count: 0,
    });

    const svc = makeService(db);
    await svc.tick(new Date('2026-12-18T12:31:00.000Z'));
    const second = await svc.tick(new Date('2026-12-18T12:32:00.000Z'));

    expect(second).toBe(0);
    expect(emitted).toHaveLength(2); // two people, once
    // The claim names the once-only guarantee in the WHERE, not in a comment.
    const claimWhere = (db.lead.updateMany.mock.calls[0]![0] as { where: Record<string, unknown> })
      .where;
    expect(claimWhere['followUpNotifiedAt']).toBeNull();
  });

  it('never pages a de-activated manager', async () => {
    const db = makeDb({ lead: { id: 'lead-1' }, liveUserIds: ['owner-1'] });
    dbCapture.current = db;

    await makeService(db).tick(new Date('2026-12-18T12:31:00.000Z'));

    expect(emitted.map((e) => e.to)).toEqual(['owner-1']);
  });

  it('drops a reminder more than a day late instead of paging anyone', async () => {
    const db = makeDb({
      lead: { id: 'lead-1', followUpAt: new Date('2026-12-16T12:30:00.000Z') },
    });
    dbCapture.current = db;

    const sent = await makeService(db).tick(new Date('2026-12-18T12:31:00.000Z'));

    expect(sent).toBe(0);
    expect(emitted).toHaveLength(0);
    // The claim still lands: a dead row must leave every future scan.
    expect(db.lead.updateMany).toHaveBeenCalledTimes(1);
  });

  it('reads the due window from the lead, not from the clock in a fixed timezone', async () => {
    const db = makeDb({ lead: { id: 'lead-1' } });
    dbCapture.current = db;
    const now = new Date('2026-12-18T12:31:00.000Z');

    await makeService(db).tick(now);

    const where = (db.lead.findMany.mock.calls[0]![0] as { where: Record<string, unknown> }).where;
    // Due = the promised instant has passed and nobody has reminded yet.
    expect(where['followUpAt']).toEqual({ not: null, lte: now });
    expect(where['followUpNotifiedAt']).toBeNull();
  });

  it('formats the appointment in IST, because the body is read in Chennai', () => {
    // 12:30Z is 18:00 in Chennai on the same day. A body saying 12:30 would send a
    // rep to call six hours early, which is the whole failure this pins.
    expect(formatFollowUpWhen(new Date('2026-12-18T12:30:00.000Z'))).toBe('18 Dec at 06:00 pm');
  });

  it('names the state in words, never the raw enum', () => {
    const db = makeDb({ lead: { id: 'lead-1' } });
    dbCapture.current = db;
    const notifications = { emit: vi.fn(async () => ({ id: 'n1' })) };
    const svc = new FollowUpRemindersService(
      { $client: db } as never,
      {
        acquireLock: vi.fn(async () => true),
        renewLease: vi.fn(async () => true),
        releaseLock: vi.fn(async () => undefined),
      } as never,
      notifications as never,
    );
    return svc.tick(new Date('2026-12-18T12:31:00.000Z')).then(() => {
      const payload = (notifications.emit.mock.calls[0] as unknown[])[1] as { body: string };
      // "Call back", not CALL_BACK - the reader is a telecaller, not the database.
      expect(payload.body).toContain('Call back');
      expect(payload.body).not.toContain('CALL_BACK');
    });
  });
});
