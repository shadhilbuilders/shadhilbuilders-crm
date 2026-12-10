// auto-assign.engine tests (T-AUTOASSIGN, 2026-09-17).
//
// Pins the pure selection logic: weighted least-loaded selection, the
// determinism tie-breaks, and the no-eligible guard. The pooling/dedup is
// exercised at the SERVICE layer (it owns the Prisma queries and the
// telecaller-only eligibility rule); this file only proves the score rule holds.
import { describe, expect, it } from 'vitest';

import {
  orderTeamsForRotation,
  pickAutoAssignCandidate,
  poolAcrossTeams,
  type AutoAssignCandidate,
  type RotationTeam,
} from './auto-assign.engine';

// T-TEAM-ROUND-ROBIN (2026-10-08): the team whose turn it is = the one routed to
// longest ago; never-routed teams (null) go first.
describe('orderTeamsForRotation', () => {
  const T = (teamId: string, lastAssignedAt: Date | null): RotationTeam => ({
    teamId,
    lastAssignedAt,
  });

  it('puts never-routed teams (null) before any routed team', () => {
    const ordered = orderTeamsForRotation([T('b', new Date('2026-10-08T10:00:00Z')), T('a', null)]);
    expect(ordered.map((t) => t.teamId)).toEqual(['a', 'b']);
  });

  it('orders routed teams oldest-first (longest since last lead goes next)', () => {
    const ordered = orderTeamsForRotation([
      T('recent', new Date('2026-10-08T12:00:00Z')),
      T('old', new Date('2026-10-08T09:00:00Z')),
      T('mid', new Date('2026-10-08T10:30:00Z')),
    ]);
    expect(ordered.map((t) => t.teamId)).toEqual(['old', 'mid', 'recent']);
  });

  it('breaks ties (same timestamp, or both null) by teamId for determinism', () => {
    const at = new Date('2026-10-08T10:00:00Z');
    expect(orderTeamsForRotation([T('z', at), T('m', at)]).map((t) => t.teamId)).toEqual([
      'm',
      'z',
    ]);
    expect(orderTeamsForRotation([T('z', null), T('m', null)]).map((t) => t.teamId)).toEqual([
      'm',
      'z',
    ]);
  });

  it('does not mutate its input and returns a new array', () => {
    const input = [T('b', null), T('a', null)];
    const snapshot = [...input];
    const out = orderTeamsForRotation(input);
    expect(input).toEqual(snapshot);
    expect(out).not.toBe(input);
  });

  it('preserves extra fields on the team objects', () => {
    const out = orderTeamsForRotation([
      { teamId: 'a', lastAssignedAt: null, autoAssignLeads: true },
    ]);
    expect(out[0]).toMatchObject({ autoAssignLeads: true });
  });
});

describe('pickAutoAssignCandidate', () => {
  it('picks the least-loaded member when everyone has the same weight', () => {
    const pool: AutoAssignCandidate[] = [
      { userId: 'tc-1', openLeads: 5, weight: 1 },
      { userId: 'tc-2', openLeads: 2, weight: 1 },
      { userId: 'tc-3', openLeads: 8, weight: 1 },
    ];
    const result = pickAutoAssignCandidate(pool);
    expect(result.kind).toBe('picked');
    if (result.kind !== 'picked') return;
    expect(result.userId).toBe('tc-2');
    expect(result.score).toBe(2);
  });

  it('breaks an equal deficit toward the member carrying less load', () => {
    // Equal weight and equal history, so the only thing left to separate them is
    // how much sits on the desk.
    const pool: AutoAssignCandidate[] = [
      { userId: 'tc-novice', openLeads: 3, weight: 1, received: 2 },
      { userId: 'tc-expert', openLeads: 6, weight: 1, received: 2 },
      { userId: 'tc-lead', openLeads: 4, weight: 1, received: 5 },
    ];
    const result = pickAutoAssignCandidate(pool);
    expect(result.kind).toBe('picked');
    if (result.kind !== 'picked') return;
    // Equal share taken -> fewer open leads (novice) wins.
    expect(result.userId).toBe('tc-novice');
  });

  it('sends the next lead to whoever waited longest, however loaded they are', () => {
    // T-PERSON-CURSOR: the whole point. tc-busy is drowning, tc-light is idle,
    // but tc-busy has not had a lead since Monday and tc-light got one an hour
    // ago - so tc-busy takes this one. Score-first selection would have starved
    // tc-busy until they cleared the backlog.
    const pool: AutoAssignCandidate[] = [
      {
        userId: 'tc-busy',
        openLeads: 40,
        weight: 1,
        lastAssignedAt: Date.parse('2026-12-07T09:00:00Z'),
      },
      {
        userId: 'tc-light',
        openLeads: 0,
        weight: 1,
        lastAssignedAt: Date.parse('2026-12-10T09:00:00Z'),
      },
    ];
    const result = pickAutoAssignCandidate(pool);
    if (result.kind !== 'picked') throw new Error('expected a pick');
    expect(result.userId).toBe('tc-busy');
  });

  it('treats "never received a lead" as the most overdue, not the least', () => {
    const pool: AutoAssignCandidate[] = [
      {
        userId: 'tc-veteran',
        openLeads: 0,
        weight: 1,
        lastAssignedAt: Date.parse('2026-12-01T00:00:00Z'),
      },
      { userId: 'tc-new', openLeads: 9, weight: 1, lastAssignedAt: null },
    ];
    const result = pickAutoAssignCandidate(pool);
    if (result.kind !== 'picked') throw new Error('expected a pick');
    expect(result.userId).toBe('tc-new');
  });

  it('the cap still outranks the cursor: an overdue member at their ceiling is skipped', () => {
    const pool: AutoAssignCandidate[] = [
      {
        userId: 'tc-capped',
        openLeads: 3,
        weight: 1,
        maxOpenLeads: 3,
        lastAssignedAt: Date.parse('2026-12-01T00:00:00Z'),
      },
      {
        userId: 'tc-free',
        openLeads: 1,
        weight: 1,
        lastAssignedAt: Date.parse('2026-12-09T00:00:00Z'),
      },
    ];
    const result = pickAutoAssignCandidate(pool);
    if (result.kind !== 'picked') throw new Error('expected a pick');
    expect(result.userId).toBe('tc-free');
  });

  it('breaks an equal deficit toward the clearer desk', () => {
    // Same weight, nothing taken in the window, no cursor, so the tie falls
    // through to open leads: the lighter desk wins.
    const pool: AutoAssignCandidate[] = [
      { userId: 'tc-a', openLeads: 4, weight: 1, received: 0 },
      { userId: 'tc-b', openLeads: 6, weight: 1, received: 0 },
    ];
    const result = pickAutoAssignCandidate(pool);
    if (result.kind !== 'picked') throw new Error('expected a pick');
    expect(result.userId).toBe('tc-a');
  });

  it('a heavier member who is behind on their share takes it despite more open leads', () => {
    // The point of weighting the cursor: expert has taken MORE (5 vs 3) but is
    // owed twice the share, so 5/2 = 2.5 is behind the novice's 3/1 = 3.0. Raw
    // counts would have handed this to the novice; share-per-weight hands it to
    // the expert, and their heavier desk does not veto it.
    const pool: AutoAssignCandidate[] = [
      { userId: 'tc-novice', openLeads: 3, weight: 1, received: 3 },
      { userId: 'tc-expert', openLeads: 8, weight: 2, received: 5 },
    ];
    const result = pickAutoAssignCandidate(pool);
    if (result.kind !== 'picked') throw new Error('expected a pick');
    expect(result.userId).toBe('tc-expert');
  });

  it('breaks true ties deterministically by userId, not by array order', () => {
    const a: AutoAssignCandidate = { userId: 'tc-a', openLeads: 2, weight: 1 };
    const b: AutoAssignCandidate = { userId: 'tc-b', openLeads: 2, weight: 1 };
    expect(pickAutoAssignCandidate([b, a])).toMatchObject({ kind: 'picked', userId: 'tc-a' });
    expect(pickAutoAssignCandidate([a, b])).toMatchObject({ kind: 'picked', userId: 'tc-a' });
  });

  it('returns no-eligible when the pool is empty or all weights are <= 0', () => {
    expect(pickAutoAssignCandidate([])).toEqual({ kind: 'no-eligible' });
    expect(pickAutoAssignCandidate([{ userId: 'tc-0', openLeads: 1, weight: 0 }])).toEqual({
      kind: 'no-eligible',
    });
  });

  it('ignores a member who opted out with weight 0 instead of treating them as idle', () => {
    // Weight 0 = "takes no auto-assigned leads". Such a member must not win by
    // scoring 0/0-ish, and must not block an eligible colleague.
    const pool: AutoAssignCandidate[] = [
      { userId: 'tc-off', openLeads: 0, weight: 0 },
      { userId: 'tc-on', openLeads: 7, weight: 1 },
    ];
    expect(pickAutoAssignCandidate(pool)).toMatchObject({
      kind: 'picked',
      userId: 'tc-on',
    });
  });
});

describe('T-MAXOPENLEADS: the cap is an eligibility gate, not a score penalty', () => {
  const TC = (
    userId: string,
    openLeads: number,
    maxOpenLeads: number | null,
    weight = 1,
    received = 0,
  ): AutoAssignCandidate => ({ userId, openLeads, weight, maxOpenLeads, received });

  it('excludes a member at or over their ceiling, even when they score lowest', () => {
    // The capped member would win on score (0.0) but is full, so the lead must
    // go to the loaded-but-uncapped colleague. This is the whole point of the
    // cap: it overrides the weighted ratio rather than merely biasing it.
    const pool: AutoAssignCandidate[] = [
      TC('tc-full', 5, 5), // at ceiling, score 5.0 - ineligible
      TC('tc-loaded', 9, 20), // under ceiling, score 9.0 - wins
    ];
    expect(pickAutoAssignCandidate(pool)).toMatchObject({
      kind: 'picked',
      userId: 'tc-loaded',
    });
  });

  it('a member under their ceiling is eligible (boundary is strict)', () => {
    const pool: AutoAssignCandidate[] = [TC('tc-at-4', 4, 5)];
    expect(pickAutoAssignCandidate(pool)).toMatchObject({
      kind: 'picked',
      userId: 'tc-at-4',
    });
    // ...and one more lead (openLeads === cap) makes them full.
    const full: AutoAssignCandidate[] = [TC('tc-at-5', 5, 5)];
    expect(pickAutoAssignCandidate(full)).toEqual({ kind: 'no-eligible' });
  });

  it('a cap of 0 excludes the member entirely (a real ceiling, not "unset")', () => {
    expect(pickAutoAssignCandidate([TC('tc-zero-cap', 0, 0)])).toEqual({
      kind: 'no-eligible',
    });
  });

  it('null and undefined ceilings are uncapped (every pre-existing row)', () => {
    // The opt-in contract: an un-migrated/undefined cap must never exclude.
    expect(pickAutoAssignCandidate([TC('tc-null', 99, null)])).toMatchObject({
      kind: 'picked',
      userId: 'tc-null',
    });
    expect(
      pickAutoAssignCandidate([{ userId: 'tc-undef', openLeads: 99, weight: 1 }]),
    ).toMatchObject({ kind: 'picked', userId: 'tc-undef' });
  });

  it('returns no-eligible when EVERY candidate is at their ceiling', () => {
    // The caller turns this into the manager handoff (pending), never a
    // sales-exec pick and never an over-cap assignment.
    const pool: AutoAssignCandidate[] = [TC('tc-a', 3, 3), TC('tc-b', 7, 7), TC('tc-c', 1, 1)];
    expect(pickAutoAssignCandidate(pool)).toEqual({ kind: 'no-eligible' });
  });

  it('a capped member does not block uncapped colleagues in the same pool', () => {
    const pool: AutoAssignCandidate[] = [
      TC('tc-full', 2, 2),
      TC('tc-free-a', 8, null),
      TC('tc-free-b', 4, null),
    ];
    expect(pickAutoAssignCandidate(pool)).toMatchObject({
      kind: 'picked',
      userId: 'tc-free-b',
    });
  });

  it('the cap and weight compose: eligibility first, then the weighted share', () => {
    // Among the eligible, weight decides the share. Both have received 4, so the
    // weight-2 expert is half as far behind their 2:1 share (4/2 = 2.0) as the
    // weight-1 novice (4/1 = 4.0) - the expert takes it. tc-capped is excluded
    // outright despite being the furthest ahead of anyone's share.
    const pool: AutoAssignCandidate[] = [
      TC('tc-capped', 1, 1, 1, 0),
      TC('tc-novice', 3, 10, 1, 4),
      TC('tc-expert', 4, 10, 2, 4),
    ];
    expect(pickAutoAssignCandidate(pool)).toMatchObject({
      kind: 'picked',
      userId: 'tc-expert',
    });
  });
});

// T-POOL-EQUAL (2026-12-10, owner): "leads needs to spread across all team
// telecaller equally when auto-assign is on". Teams no longer take turns; every
// telecaller of every auto-assign team competes in one pool, one entry per
// person.
describe('poolAcrossTeams', () => {
  it('merges memberships from every team into one entry per person', () => {
    const pooled = poolAcrossTeams(
      [
        { userId: 'a', teamId: 'team-1', weight: 1 },
        { userId: 'b', teamId: 'team-1', weight: 1 },
        { userId: 'c', teamId: 'team-2', weight: 1 },
      ],
      new Map([
        ['a', 2],
        ['b', 0],
        ['c', 0],
      ]),
    );
    expect(pooled.map((p) => p.userId).sort()).toEqual(['a', 'b', 'c']);
    expect(pooled.find((p) => p.userId === 'a')?.openLeads).toBe(2);
    // ...and the pick over that pool is the least-loaded person, whichever team
    // they sit on. Team size plays no part.
    const pick = pickAutoAssignCandidate(pooled);
    expect(pick.kind).toBe('picked');
    if (pick.kind === 'picked') expect(['b', 'c']).toContain(pick.userId);
  });

  it('counts a person on two teams once, with the HIGHEST weight', () => {
    const pooled = poolAcrossTeams(
      [
        { userId: 'dup', teamId: 'team-1', weight: 1 },
        { userId: 'dup', teamId: 'team-2', weight: 4 },
      ],
      new Map(),
    );
    expect(pooled).toHaveLength(1);
    expect(pooled[0]!.weight).toBe(4);
  });

  it('counts a person on two teams once, with the STRICTEST cap', () => {
    const pooled = poolAcrossTeams(
      [
        { userId: 'dup', teamId: 'team-1', weight: 1, maxOpenLeads: null },
        { userId: 'dup', teamId: 'team-2', weight: 1, maxOpenLeads: 3 },
      ],
      new Map(),
    );
    // A second seat must not raise the ceiling: 3, not "uncapped".
    expect(pooled[0]!.maxOpenLeads).toBe(3);
  });

  it('an uncapped seat does not override a capped one, and vice versa', () => {
    const capped = poolAcrossTeams(
      [{ userId: 'x', teamId: 't', weight: 1, maxOpenLeads: 2 }],
      new Map(),
    );
    expect(capped[0]!.maxOpenLeads).toBe(2);
    const uncapped = poolAcrossTeams(
      [{ userId: 'y', teamId: 't', weight: 1, maxOpenLeads: null }],
      new Map(),
    );
    expect(uncapped[0]!.maxOpenLeads).toBeNull();
  });

  it('remembers which team the winning seat belongs to (for the audit)', () => {
    const pooled = poolAcrossTeams([{ userId: 'a', teamId: 'team-7', weight: 1 }], new Map());
    expect(pooled[0]!.teamId).toBe('team-7');
  });
});
