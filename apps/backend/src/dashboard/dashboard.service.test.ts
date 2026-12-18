// Dashboard service tests - autoplan 2026-09-08.
//
// Pins:
//   1. Role scoping: TELECALLER/SALES_EXEC see own leads (ownerId=actor.sub),
//      MANAGER sees team (via managerTeamId lookup), ADMIN/OWNER see all.
//   2. projectId filter applied to lead/visit/booking where clauses.
//   3. noShowRate guards divide-by-zero → 0.
//   4. avgTimeToFirstTouch null when no activity rows.
//   5. leadsOverTime + visitsThisWeek zero-fill missing days.
//   6. bookingsByStatus + teamPerformance owner-name join.
//
// Test strategy: stub withRlsContext to invoke the callback with a fake tx
// that records calls and returns canned rows (same as projects.service.test.ts).
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { JwtPayload } from '@shadhil/auth';

import { DashboardService } from './dashboard.service';
import { withRlsContext } from '@shadhil/database';

type MockArgs = Record<string, unknown> & {
  where?: Record<string, unknown>;
  by?: string[];
  _count?: Record<string, unknown>;
  select?: Record<string, unknown>;
};

type GroupByRow = {
  state?: string;
  source?: string | null;
  ownerId?: string;
  status?: string;
  role?: string;
  createdAt?: Date;
  _count?: { _all: number };
};

/** A Lead row as the follow-up query selects it. */
type FollowUpFixture = {
  id: string;
  name: string;
  phone: string;
  state: string;
  followUpAt: Date | null;
  ownerId: string;
  teamId: string | null;
  projectId: string;
};

type MockTx = {
  lead: {
    count: Mock<(args: MockArgs) => Promise<number>>;
    groupBy: Mock<(args: MockArgs) => Promise<GroupByRow[]>>;
    /** The follow-up lists (2026-12-18): two reads + a count on Lead.followUpAt. */
    findMany: Mock<(args: MockArgs) => Promise<FollowUpFixture[]>>;
  };
  siteVisit: {
    count: Mock<(args: MockArgs) => Promise<number>>;
    /** Today's visits grouped by status: OPEN vs DONE is the card's whole point. */
    groupBy: Mock<(args: MockArgs) => Promise<Array<{ status: string; _count: { _all: number } }>>>;
    findMany: Mock<(args: MockArgs) => Promise<Array<{ status: string; scheduledFor: Date }>>>;
  };
  booking: {
    count: Mock<(args: MockArgs) => Promise<number>>;
    groupBy: Mock<(args: MockArgs) => Promise<GroupByRow[]>>;
  };
  user: {
    findMany: Mock<(args: MockArgs) => Promise<Array<{ id: string; name: string }>>>;
    groupBy: Mock<(args: MockArgs) => Promise<GroupByRow[]>>;
  };
  team: {
    findFirst: Mock<(args: MockArgs) => Promise<{ id: string } | null>>;
    /** The follow-up card names each row's manager in ONE batch lookup. */
    findMany: Mock<
      (args: MockArgs) => Promise<Array<{ id: string; manager: { name: string } | null }>>
    >;
  };
  teamMember: {
    findMany: Mock<(args: MockArgs) => Promise<Array<{ userId: string }>>>;
  };
  auditLog: {
    count: Mock<(args: MockArgs) => Promise<number>>;
    groupBy: Mock<(args: MockArgs) => Promise<GroupByRow[]>>;
  };
  $queryRaw: Mock<(query: unknown) => Promise<Array<{ deltaMin: number | null }>>>;
};

const txCapture: { current: MockTx | undefined } = { current: undefined };

function makeTx(overrides: {
  leadCount?: number;
  teamId?: string | null;
  deltaMin?: number | null;
  visitStatuses?: Array<{ status: string; scheduledFor: Date }>;
  teamMembers?: Array<{ userId: string }>;
  /** Every live call-back in scope. The two reads filter it by the day window. */
  followUpLeads?: FollowUpFixture[];
}): MockTx {
  const now = new Date();
  return {
    lead: {
      // Two different counts read this method: the KPI counts (canned) and the
      // follow-up total, which is defined by the `followUpAt` predicate. Answer the
      // predicate from the fixture so `allCount` is the real total, exactly as the
      // service reads it.
      count: vi.fn(async (args: MockArgs) => {
        const where = (args.where ?? {}) as Record<string, unknown>;
        if ('followUpAt' in where) {
          return (overrides.followUpLeads ?? []).filter((r) => r.followUpAt !== null).length;
        }
        return overrides.leadCount ?? 0;
      }),
      groupBy: vi.fn(async (args: MockArgs) => {
        const by = (args.by ?? []) as string[];
        if (by.includes('state')) {
          return [
            { state: 'NEW', _count: { _all: 3 } },
            { state: 'WON', _count: { _all: 1 } },
          ];
        }
        if (by.includes('source')) {
          return [
            { source: 'META_AD', _count: { _all: 2 } },
            { source: null, _count: { _all: 1 } },
          ];
        }
        if (by.includes('ownerId')) {
          return [
            { ownerId: 'owner-1', _count: { _all: 4 } },
            { ownerId: 'owner-2', _count: { _all: 2 } },
          ];
        }
        if (by.includes('createdAt')) {
          return [
            { createdAt: new Date(now.getTime() - 24 * 60 * 60 * 1000), _count: { _all: 5 } },
          ];
        }
        return [];
      }),
      // The follow-up service issues the SAME shape twice: once narrowed to the
      // day window, once unbounded. Answer honestly from the fixture by applying
      // whatever `followUpAt` range the caller asked for, so a test can tell the
      // two lists apart instead of seeing the same canned rows in both.
      findMany: vi.fn(async (args: MockArgs) => {
        const rows = (overrides.followUpLeads ?? []).filter(
          (r): r is FollowUpFixture & { followUpAt: Date } => r.followUpAt !== null,
        );
        const range = (args.where?.['followUpAt'] ?? {}) as Record<string, unknown>;
        const gte = range['gte'] instanceof Date ? (range['gte'] as Date) : null;
        const lt = range['lt'] instanceof Date ? (range['lt'] as Date) : null;
        return rows
          .filter(
            (r) => (gte === null || r.followUpAt >= gte) && (lt === null || r.followUpAt < lt),
          )
          .sort((a, b) => a.followUpAt.getTime() - b.followUpAt.getTime());
      }),
    },
    siteVisit: {
      count: vi.fn(async () => 2),
      // Two finished, one still to conduct - the shape that produced the owner's
      // "count 2, list empty" report, so the mock carries both buckets.
      groupBy: vi.fn(async () => [
        { status: 'SCHEDULED', _count: { _all: 1 } },
        { status: 'COMPLETED', _count: { _all: 2 } },
      ]),
      findMany: vi.fn(async () => overrides.visitStatuses ?? []),
    },
    booking: {
      count: vi.fn(async () => 1),
      groupBy: vi.fn(async () => [
        { status: 'HOLD', _count: { _all: 1 } },
        { status: 'APPROVED', _count: { _all: 2 } },
      ]),
    },
    user: {
      findMany: vi.fn(async () => [
        { id: 'owner-1', name: 'Priya' },
        { id: 'owner-2', name: 'Arjun' },
      ]),
      groupBy: vi.fn(async (args: MockArgs) => {
        const by = (args.by ?? []) as string[];
        if (by.includes('role')) {
          return [
            { role: 'ADMIN', _count: { _all: 1 } },
            { role: 'MANAGER', _count: { _all: 2 } },
          ];
        }
        return [];
      }),
    },
    team: {
      findFirst: vi.fn(async () =>
        overrides.teamId === undefined
          ? { id: 'team-1' }
          : overrides.teamId === null
            ? null
            : { id: overrides.teamId },
      ),
      // T-TEAM-AUTHORITATIVE (2026-09-13): managerTeamIds() resolves via
      // TeamAccessService.getManagedTeamIds(), which calls findMany (a
      // manager may lead multiple teams) - mirror findFirst's fixture.
      findMany: vi.fn(async (args: MockArgs) =>
        // Two callers now share this mock: TeamAccessService (ids only) and the
        // follow-up card, which selects `manager: { name }`. Branch on the select
        // rather than returning a shape that satisfies neither.
        args.select !== undefined && 'manager' in (args.select as Record<string, unknown>)
          ? [{ id: 'team-1', manager: { name: 'Manager One' } }]
          : overrides.teamId === undefined
            ? [{ id: 'team-1' }]
            : overrides.teamId === null
              ? []
              : [{ id: overrides.teamId }],
      ),
    },
    // 2026-12-10: a manager's lane also follows the PEOPLE. The dashboard and
    // the leads page must resolve the same member set or one of them shows a
    // number the other cannot explain.
    teamMember: {
      findMany: vi.fn(async () => overrides.teamMembers ?? []),
    },
    auditLog: {
      count: vi.fn(async () => 3),
      groupBy: vi.fn(async () => [
        { createdAt: new Date(now.getTime() - 24 * 60 * 60 * 1000), _count: { _all: 2 } },
      ]),
    },
    $queryRaw: vi.fn(async () =>
      overrides.deltaMin === undefined ? [{ deltaMin: 45 }] : [{ deltaMin: overrides.deltaMin }],
    ),
  } as unknown as MockTx;
}

vi.mock('@shadhil/database', () => {
  return {
    prisma: {},
    rlsContextFrom: vi.fn(
      (actor: { sub: string; role: string; organizationId?: string | null }) => ({
        userId: actor.sub,
        role: actor.role,
        organizationId: actor.organizationId ?? 'ceid01lpfe1esm8jwsxid41k28',
      }),
    ),
    Prisma: {
      raw: (sql: string) => sql,
    },
    withRlsContext: vi.fn(
      async (_client: unknown, _ctx: unknown, callback: (t: unknown) => unknown) => {
        return callback(txCapture.current);
      },
    ),
  };
});

const ownerActor: JwtPayload = {
  sub: 'owner-1',
  email: 'owner@shadhilbuilders.in',
  role: 'OWNER',
  organizationId: 'ceid01lpfe1esm8jwsxid41k28',
  iat: 1_000_000,
  exp: 1_000_000 + 3600,
  iss: 'shadhil-bff',
};

const adminActor: JwtPayload = { ...ownerActor, sub: 'admin-1', role: 'ADMIN' };
const managerActor: JwtPayload = { ...ownerActor, sub: 'mgr-1', role: 'MANAGER' };
const telecallerActor: JwtPayload = { ...ownerActor, sub: 'tc-1', role: 'TELECALLER' };
const salesExecActor: JwtPayload = { ...ownerActor, sub: 'se-1', role: 'SALES_EXEC' };

describe('DashboardService.getStats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txCapture.current = makeTx({});
  });

  it('ADMIN sees all leads (no owner/team narrowing)', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(adminActor, {});
    const leadCountArgs = tx.lead.count.mock.calls[0]![0] as MockArgs;
    expect(leadCountArgs.where).not.toHaveProperty('ownerId');
    expect(leadCountArgs.where).not.toHaveProperty('teamId');
  });

  it('TELECALLER sees only own leads (ownerId=actor.sub)', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(telecallerActor, {});
    const leadCountArgs = tx.lead.count.mock.calls[0]![0] as MockArgs;
    expect(leadCountArgs.where).toMatchObject({ ownerId: 'tc-1' });
  });

  it('MANAGER sees team leads and their own (via managerTeamIds lookup)', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(managerActor, {});
    const leadCountArgs = tx.lead.count.mock.calls[0]![0] as MockArgs;
    // 2026-12-10: the lane follows the PEOPLE as well as the team column - a
    // manager counts what their team members own, whatever team the row files
    // under, plus their own leads. The fixture has no members, so this run pins
    // the two-limb shape; the member limbs are pinned in the test below.
    expect(leadCountArgs.where).toMatchObject({
      AND: [
        {
          OR: [{ teamId: { in: ['team-1'] } }, { ownerId: 'mgr-1' }, { coOwnerId: 'mgr-1' }],
        },
      ],
    });
  });

  it('MANAGER counts leads owned by a team member on another team', async () => {
    // The bug the owner reported: a lead owned by one of the manager's people
    // but filed under a different team column was missing from the dashboard.
    txCapture.current = makeTx({ teamMembers: [{ userId: 'tc-1' }, { userId: 'se-1' }] });
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(managerActor, {});
    // Select by shape, not position: the unassigned-leads count also calls
    // lead.count and may run first (T-DASH-ORPHAN-EXPLAIN).
    const scoped = tx.lead.count.mock.calls
      .map((c) => (c[0] as MockArgs).where)
      .find((w) => w !== undefined && Array.isArray(w['AND']));
    expect(scoped).toMatchObject({
      AND: [
        {
          OR: [
            { teamId: { in: ['team-1'] } },
            { ownerId: { in: ['tc-1', 'se-1'] } },
            { coOwnerId: { in: ['tc-1', 'se-1'] } },
            { ownerId: 'mgr-1' },
            { coOwnerId: 'mgr-1' },
          ],
        },
      ],
    });
  });

  it('SALES_EXEC sees only their own leads, same lane as a telecaller', async () => {
    // 2026-12-10: the owner asked for the numbers to be right for "telecaller
    // and manager and sales_exec and owner and admin". The exec lane had no
    // test of its own, so a change to the telecaller branch could have moved it
    // silently.
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(salesExecActor, {});
    const leadCountArgs = tx.lead.count.mock.calls[0]![0] as MockArgs;
    expect(leadCountArgs.where).toMatchObject({ ownerId: 'se-1' });
  });

  it('OWNER sees every lead in the organization, like an admin', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(ownerActor, {});
    const leadCountArgs = tx.lead.count.mock.calls[0]![0] as MockArgs;
    expect(leadCountArgs.where).not.toHaveProperty('ownerId');
    expect(leadCountArgs.where).not.toHaveProperty('teamId');
    // Same scope as the admin: no owner/team narrowing at all, and no AND
    // wrapper - the org boundary is the RLS context, not a where clause.
    expect(leadCountArgs.where).not.toHaveProperty('AND');
    expect(leadCountArgs.where).toMatchObject({ project: { deletedAt: null } });
  });

  it('projectId filter is applied to the lead where clause', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(adminActor, { projectId: 'proj-metro' });
    // T-DASH-ORPHAN-EXPLAIN: the unassigned-leads count also calls lead.count and
    // runs FIRST, so call index 0 is no longer the scoped one (`projectId: null`).
    // Select by shape instead of by position - an order-sensitive assertion here
    // would break again the next time an aggregate is added.
    const scoped = tx.lead.count.mock.calls
      .map((c) => (c[0] as MockArgs).where)
      .find((w) => w !== undefined && w['projectId'] === 'proj-metro');
    expect(scoped).toBeDefined();
    expect(scoped).toMatchObject({ projectId: 'proj-metro' });
  });

  it('never asks for leads with a NULL project - that state cannot exist', async () => {
    // T-LEAD-PROJECT-REQUIRED (2026-09-16): `Lead.projectId` is NOT NULL, so a
    // `projectId: null` filter is both invalid to Prisma and meaningless. A
    // counter built on it (the removed `unassignedLeads`) could only ever read 0,
    // which is worse than no counter: it looks like information.
    const svc = new DashboardService({ $client: {} } as never);
    const tx = txCapture.current!;
    await svc.getStats(adminActor, { projectId: 'proj-metro' });
    const nullScope = tx.lead.count.mock.calls
      .map((c) => (c[0] as MockArgs).where)
      .find((w) => w !== undefined && w['projectId'] === null);
    expect(nullScope).toBeUndefined();
  });

  it('noShowRate guards divide-by-zero → 0 when no outcomes logged', async () => {
    txCapture.current = makeTx({ visitStatuses: [] });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.kpis.noShowRate).toBe(0);
  });

  it('noShowRate computes NO_SHOW / (COMPLETED + NO_SHOW)', async () => {
    txCapture.current = makeTx({
      visitStatuses: [
        { status: 'COMPLETED', scheduledFor: new Date() },
        { status: 'COMPLETED', scheduledFor: new Date() },
        { status: 'NO_SHOW', scheduledFor: new Date() },
      ],
    });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.kpis.noShowRate).toBeCloseTo(33.33, 1);
  });

  it('avgTimeToFirstTouch is null when no activity rows exist', async () => {
    txCapture.current = makeTx({ deltaMin: null });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.kpis.avgTimeToFirstTouch).toBeNull();
  });

  it('avgTimeToFirstTouch returns rounded minutes when activity exists', async () => {
    txCapture.current = makeTx({ deltaMin: 45.6 });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.kpis.avgTimeToFirstTouch).toBe(46);
  });

  it('leadsOverTime zero-fills to 14 days', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.leadsOverTime).toHaveLength(14);
    // The one seeded bucket (yesterday) has count 5; the rest are 0.
    const withData = stats.leadsOverTime.filter((b) => b.count > 0);
    expect(withData.length).toBeGreaterThanOrEqual(1);
  });

  it('visitsThisWeek zero-fills to 7 days (Mon-Sun)', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.visitsThisWeek).toHaveLength(7);
  });

  it('teamPerformance joins owner names', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    const byOwner = stats.teamPerformance.find((t) => t.ownerId === 'owner-1');
    expect(byOwner?.ownerName).toBe('Priya');
    expect(byOwner?.count).toBe(4);
  });

  it('bookingsByStatus returns status buckets', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.bookingsByStatus).toEqual([
      { status: 'HOLD', count: 1 },
      { status: 'APPROVED', count: 2 },
    ]);
  });

  it('leadSources filters out null sources', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.leadSources).toEqual([{ source: 'META_AD', count: 2 }]);
  });
});

describe('DashboardService.getOverviewStats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txCapture.current = makeTx({});
  });

  it('ADMIN can view the cross-project overview', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getOverviewStats(adminActor);
    expect(stats.kpis.totalLeads).toBe(0);
    expect(stats.kpis.reassignments7d).toBe(3);
    expect(stats.kpis.auditEvents24h).toBe(3);
    expect(stats.kpis.usersByRole).toEqual([
      { role: 'ADMIN', count: 1 },
      { role: 'MANAGER', count: 2 },
    ]);
  });

  it('OWNER can view the cross-project overview', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getOverviewStats(ownerActor);
    expect(stats.kpis.totalLeads).toBe(0);
  });

  it('MANAGER is rejected with 403 (overview is admin/owner only)', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    await expect(svc.getOverviewStats(managerActor)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('TELECALLER is rejected with 403', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    await expect(svc.getOverviewStats(telecallerActor)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('pipeline + visitsThisWeek + auditTimeline are zero-filled', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getOverviewStats(adminActor);
    expect(stats.pipeline).toEqual([
      { status: 'NEW', count: 3 },
      { status: 'WON', count: 1 },
    ]);
    expect(stats.visitsThisWeek).toHaveLength(7);
    // auditTimeline is the 90-day series backing the /overview interactive
    // area chart (7d/30d/90d ranges are filtered client-side).
    expect(stats.auditTimeline).toHaveLength(90);
  });
});

// ── Today's visits: OPEN vs DONE (owner report, 2026-11-22) ───────────────────
// Production showed "Today's visits 2" above an empty list: two COMPLETED visits
// counted toward a number that reads as work waiting. The card now counts what
// is still to conduct and names the finished ones in its subtitle, so the number
// and the SCHEDULED-only list beside it cannot disagree.
describe('DashboardService.getStats - follow-ups (2026-12-18)', () => {
  // Owner: "show all follow ups leads and today follow ups leads on the dashboard
  // for easy access". The two lists have to answer different questions, and a lead
  // whose appointment has passed must be in BOTH - it is the most urgent thing on
  // the page, not something today's window silently drops.
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const inTwoHours = new Date(dayStart.getTime() + 2 * 60 * 60 * 1000);
  const inTwoDays = new Date(dayStart.getTime() + 50 * 60 * 60 * 1000);
  const yesterday = new Date(dayStart.getTime() - 3 * 60 * 60 * 1000);

  const lead = (id: string, at: Date, teamId: string | null = 'team-1'): FollowUpFixture => ({
    id,
    name: `Lead ${id}`,
    phone: '9000000000',
    state: 'CALL_BACK',
    followUpAt: at,
    ownerId: 'owner-1',
    teamId,
    projectId: 'project-1',
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('splits today from everything outstanding, soonest first in both', async () => {
    txCapture.current = makeTx({
      followUpLeads: [
        lead('late-1', inTwoDays),
        lead('due-today', inTwoHours),
        lead('missed-yesterday', yesterday),
      ],
    });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {
      followUpsFrom: dayStart.toISOString(),
      followUpsTo: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    });

    // Today = inside the operator's window only, and NOT the one that slipped past.
    expect(stats.followUps.today.map((r) => r.id)).toEqual(['due-today']);
    // All = every promise, earliest first, including yesterday's miss.
    expect(stats.followUps.all.map((r) => r.id)).toEqual([
      'missed-yesterday',
      'due-today',
      'late-1',
    ]);
    expect(stats.followUps.todayCount).toBe(1);
    expect(stats.followUps.allCount).toBe(3);
    expect(stats.followUps.allTruncated).toBe(false);
  });

  it('names the owner and the team manager on every row', async () => {
    txCapture.current = makeTx({ followUpLeads: [lead('due-today', inTwoHours)] });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});

    const row = stats.followUps.today[0]!;
    // The owner name comes from the user lookup the dashboard already runs.
    expect(row.ownerName).toBe('Priya');
    // A lead with no team has no manager, and the row says so rather than guessing.
    expect(row.managerName).toBe('Manager One');
    expect(row.followUpAt).toBe(inTwoHours.toISOString());
  });

  it('reads a lead with no team as having no manager', async () => {
    txCapture.current = makeTx({ followUpLeads: [lead('no-team', inTwoHours, null)] });
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});

    expect(stats.followUps.all[0]?.managerName).toBeNull();
  });

  it('scopes the lists to the caller, like every other card on the page', async () => {
    txCapture.current = makeTx({ followUpLeads: [lead('due-today', inTwoHours)] });
    const svc = new DashboardService({ $client: {} } as never);
    await svc.getStats(telecallerActor, {});

    // Call 0 is the "today" read (day window), call 1 is the unbounded "all" read.
    const whereToday = (txCapture.current!.lead.findMany.mock.calls[0]![0] as MockArgs)
      .where as Record<string, unknown>;
    const whereAll = (txCapture.current!.lead.findMany.mock.calls[1]![0] as MockArgs)
      .where as Record<string, unknown>;
    // A telecaller's card must not list a colleague's promise.
    expect(whereToday['ownerId']).toBe('tc-1');
    expect(whereAll['ownerId']).toBe('tc-1');
    // And the "live appointment" predicate is the non-null date alone - no second
    // copy of the CALL_BACK rule lives in this query.
    expect(whereAll['followUpAt']).toEqual({ not: null });
    expect(whereAll).not.toHaveProperty('state');
    expect(whereToday['followUpAt']).toHaveProperty('gte');
  });
});

describe('DashboardService.getStats - visits today split', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txCapture.current = makeTx({});
  });

  it('reports open, done and total so the card can lead with the open count', async () => {
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    // Mock: 1 SCHEDULED + 2 COMPLETED.
    expect(stats.kpis.visitsTodayOpen).toBe(1);
    expect(stats.kpis.visitsTodayDone).toBe(2);
    expect(stats.kpis.visitsToday).toBe(3);
  });

  it('counts a NO_SHOW as done, not as work still ahead', async () => {
    const tx = makeTx({});
    tx.siteVisit.groupBy = vi.fn(async () => [
      { status: 'NO_SHOW', _count: { _all: 2 } },
      { status: 'CANCELLED', _count: { _all: 5 } },
    ]);
    txCapture.current = tx;
    const svc = new DashboardService({ $client: {} } as never);
    const stats = await svc.getStats(adminActor, {});
    expect(stats.kpis.visitsTodayOpen).toBe(0);
    expect(stats.kpis.visitsTodayDone).toBe(2);
    // A withdrawn visit is not work that happens today, so it is in neither.
    expect(stats.kpis.visitsToday).toBe(2);
  });

  it("buckets today's visits in the WINDOW the caller sent, not the server day", async () => {
    // 2026-12-04 (owner's report): the "Visits today" card counted the server's
    // UTC day while the list under it used the browser's day. In IST the two are
    // 5.5 hours apart, so for a third of every day the card and the list counted
    // different visits. The page now sends the window it queried the list with.
    const tx = makeTx({});
    const groupBy = vi.fn(async (_args: unknown) => [{ status: 'SCHEDULED', _count: { _all: 4 } }]);
    tx.siteVisit.groupBy = groupBy;
    txCapture.current = tx;
    const svc = new DashboardService({ $client: {} } as never);

    const from = '2026-12-04T18:30:00.000Z';
    const to = '2026-12-05T18:30:00.000Z';
    const stats = await svc.getStats(adminActor, { visitsFrom: from, visitsTo: to });

    expect(stats.kpis.visitsTodayOpen).toBe(4);
    const where = (
      groupBy.mock.calls[0]?.[0] as { where: { scheduledFor: { gte: Date; lt: Date } } }
    ).where;
    expect(where.scheduledFor.gte.toISOString()).toBe(from);
    expect(where.scheduledFor.lt.toISOString()).toBe(to);
  });

  it('falls back to the server day when the caller sends no window', async () => {
    // Half a window is not a window: without both instants the old behaviour
    // stands, so a caller that was never updated keeps working.
    const tx = makeTx({});
    const groupBy = vi.fn(async (_args: unknown) => [{ status: 'SCHEDULED', _count: { _all: 1 } }]);
    tx.siteVisit.groupBy = groupBy;
    txCapture.current = tx;
    const svc = new DashboardService({ $client: {} } as never);

    await svc.getStats(adminActor, { visitsFrom: '2026-12-04T18:30:00.000Z' });

    const where = (
      groupBy.mock.calls[0]?.[0] as { where: { scheduledFor: { gte: Date; lt: Date } } }
    ).where;
    const spanHours =
      (where.scheduledFor.lt.getTime() - where.scheduledFor.gte.getTime()) / 3_600_000;
    expect(spanHours).toBe(24);
  });
});
