// Lead state-machine tests (pure-function; no DB).
//
// The whole point of the state-machine module is that every transition
// edge and every role gate has a named, failing-here-not-in-prod test.
// `it.each` drives the table so adding a new state or role surfaces a
// missing assertion immediately.
//
// Coverage:
//   1. EVERY (from, to) pair that is NOT in TRANSITIONS returns INVALID_TRANSITION
//      for every role.
//   2. EVERY (from, to) pair that IS in TRANSITIONS returns ALLOWED for
//      ADMIN/OWNER (they override) and for MANAGER (non-terminal).
//   3. TELECALLER + SALES_EXEC gates reject out-of-lane transitions.
//   4. Terminal states (WON, LOST, RNR, SPAM) have no forward edges for a
//      non-Admin. SPAM is the single exception: its one undo edge (SPAM -> NEW)
//      is open to the telecaller who marked it and their manager (2026-12-17).
//   5. SAME_STATE is always allowed (idempotent).
//   6. ROLE_FORBIDDEN takes precedence over INVALID_TRANSITION when the
//      edge exists but the role can't traverse it.

import { describe, expect, it } from 'vitest';

import {
  LEAD_STATES,
  TELECALLER_WORKLOAD_STATES,
  allowedNextStates,
  canTransition,
  type LeadState,
  type Role,
} from './leads.state-machine';

const ROLES: readonly Role[] = ['OWNER', 'ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC'];

// Terminal = finished. RNR left this list on 2026-12-18: a ring-out is an attempt,
// not a verdict, and the retry loop below is what the owner asked for.
const TERMINAL_STATES: readonly LeadState[] = ['WON', 'LOST', 'SPAM'];

// The transition table mirrored from the source. Duplicated deliberately
// (the test is the spec) - if the source drifts the test fails loudly.
const ALLOWED_EDGES: Readonly<Record<LeadState, readonly LeadState[]>> = {
  NEW: ['CONTACTED', 'VISIT_REQUESTED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST', 'SPAM'],
  CONTACTED: [
    'NEW',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
    'SPAM',
  ],
  VISIT_REQUESTED: [
    'CONTACTED',
    'VISIT_SCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
    'SPAM',
  ],
  VISIT_SCHEDULED: [
    'VISIT_REQUESTED',
    'VISITED',
    'NO_SHOW',
    'RESCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
  ],
  VISITED: ['NEGOTIATION', 'VISIT_REQUESTED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST'],
  NEGOTIATION: [
    'VISITED',
    'VISIT_REQUESTED',
    'BOOKING_INITIATED',
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
    'LOST',
  ],
  BOOKING_INITIATED: ['NEGOTIATION', 'WON', 'LOST'],
  WON: [],
  LOST: [],
  RNR: ['CONTACTED', 'VISIT_REQUESTED', 'UNRESPONSIVE', 'CALL_BACK', 'LOST', 'SPAM'],
  UNRESPONSIVE: ['CONTACTED', 'VISIT_REQUESTED', 'RNR', 'CALL_BACK', 'LOST', 'SPAM'],
  CALL_BACK: [
    'CONTACTED',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'RNR',
    'UNRESPONSIVE',
    'LOST',
    'SPAM',
  ],
  RESCHEDULED: ['VISIT_REQUESTED', 'VISIT_SCHEDULED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST'],
  NO_SHOW: ['VISIT_REQUESTED', 'VISIT_SCHEDULED', 'RNR', 'UNRESPONSIVE', 'CALL_BACK', 'LOST'],
  SPAM: ['NEW'],
};

describe('leads.state-machine - LEAD_STATES source-of-truth', () => {
  it('includes every LeadState the engine reasons about', () => {
    // 12 values today; this test exists to force a re-look on every enum
    // change, not to assert the specific count.
    expect(LEAD_STATES.length).toBeGreaterThanOrEqual(10);
    for (const terminal of TERMINAL_STATES) {
      expect(LEAD_STATES).toContain(terminal);
    }
    expect(LEAD_STATES).not.toContain('CANCELLED'); // VisitStatus, not LeadState
  });

  it('every state in LEAD_STATES has a TRANSITIONS row', () => {
    for (const state of LEAD_STATES) {
      expect(ALLOWED_EDGES).toHaveProperty(state);
    }
  });
});

describe('canTransition - SAME_STATE is always allowed', () => {
  it.each(LEAD_STATES)('%s → %s returns ok=true reason=SAME_STATE', (state) => {
    const result = canTransition({ from: state, to: state, role: 'TELECALLER' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.reason).toBe('SAME_STATE');
  });
});

describe('canTransition - ADMIN/OWNER drive every existing edge', () => {
  for (const from of LEAD_STATES) {
    for (const to of ALLOWED_EDGES[from]) {
      if (from === to) continue;
      it(`ADMIN: ${from} → ${to}`, () => {
        const result = canTransition({ from, to, role: 'ADMIN' });
        expect(result.ok).toBe(true);
      });
      it(`OWNER: ${from} → ${to}`, () => {
        const result = canTransition({ from, to, role: 'OWNER' });
        expect(result.ok).toBe(true);
      });
    }
  }
});

describe('canTransition - ADMIN/OWNER can re-open terminal states', () => {
  // Re-open targets: any non-terminal state. The graph itself doesn't
  // include these edges (terminal states have no out-edges in the
  // canonical model), so the admin override applies.
  const reopenTargets: readonly LeadState[] = [
    'NEW',
    'CONTACTED',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'VISITED',
    'NEGOTIATION',
    'BOOKING_INITIATED',
  ];
  for (const terminal of TERMINAL_STATES) {
    for (const to of reopenTargets) {
      it(`ADMIN: ${terminal} → ${to} (re-open)`, () => {
        const result = canTransition({ from: terminal, to, role: 'ADMIN' });
        expect(result.ok).toBe(true);
      });
    }
  }
});

describe('canTransition - non-existent edges reject non-admin roles', () => {
  for (const from of LEAD_STATES) {
    for (const to of LEAD_STATES) {
      if (from === to) continue;
      // Skip edges that ARE in the graph (handled by other describes).
      if (ALLOWED_EDGES[from].includes(to)) continue;
      // ADMIN/OWNER can re-open terminals - those edges are NOT in the
      // graph but ARE legal for admin/owner. Skip those cases here.
      const isReopen = TERMINAL_STATES.includes(from) && !TERMINAL_STATES.includes(to);
      if (isReopen) continue;
      it(`${from} → ${to} is INVALID_TRANSITION for every non-admin role`, () => {
        for (const role of ['MANAGER', 'TELECALLER', 'SALES_EXEC'] as const) {
          const result = canTransition({ from, to, role });
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.code).toBe('INVALID_TRANSITION');
        }
      });
    }
  }
});

describe('canTransition - MANAGER can drive any non-terminal edge', () => {
  for (const from of LEAD_STATES) {
    if (TERMINAL_STATES.includes(from)) continue; // MANAGER can't reopen terminal
    for (const to of ALLOWED_EDGES[from]) {
      it(`MANAGER: ${from} → ${to}`, () => {
        const result = canTransition({ from, to, role: 'MANAGER' });
        expect(result.ok).toBe(true);
      });
    }
  }
});

describe('canTransition - MANAGER cannot reopen terminal states', () => {
  for (const terminal of TERMINAL_STATES) {
    for (const to of LEAD_STATES) {
      if (to === terminal) continue;
      // The owner's spam decision: a manager may undo a spam verdict to NEW.
      // Everything else a terminal state could reopen to still belongs to ADMIN.
      if (terminal === 'SPAM' && to === 'NEW') continue;
      it(`MANAGER: ${terminal} → ${to} is non-ok`, () => {
        const result = canTransition({ from: terminal, to, role: 'MANAGER' });
        expect(result.ok).toBe(false);
      });
    }
  }
});

describe('canTransition - TELECALLER lane (both lanes, 2026-12-08)', () => {
  // 2026-12-08 (owner): "make sure telecaller can do both telecaller and
  // sales_exec work". The telecaller drives the exec lane too, so VISITED,
  // NEGOTIATION and BOOKING_INITIATED moved INTO this lane. The lane split was
  // a two-people-per-project seat design, never an RLS rule - the policies
  // already treat TELECALLER and SALES_EXEC alike on these rows.
  const telecallerLane: readonly LeadState[] = [
    'NEW',
    'CONTACTED',
    'VISIT_REQUESTED',
    'VISIT_SCHEDULED',
    'RESCHEDULED',
    'NO_SHOW',
    'VISITED',
    'NEGOTIATION',
    'BOOKING_INITIATED',
    // Call-attempt outcomes (2026-12-18) belong to whoever dials, so a rep can
    // leave them without an admin.
    'RNR',
    'UNRESPONSIVE',
    'CALL_BACK',
  ];
  // The visit handoff (VISIT_SCHEDULED → VISITED) is NOT reserved from the
  // telecaller any more: 2026-12-04 (owner) "a telecaller can do the work for a
  // sales exec as well". They may attend the site and record the visit as done,
  // and the lead has to follow or the deal strands at Visit booked. So the lane
  // uses the raw TRANSITIONS list for every state it owns, including that edge.
  const HANDOFF_RESERVED: Readonly<Record<string, readonly LeadState[]>> = {};
  for (const from of telecallerLane) {
    const reserved = HANDOFF_RESERVED[from] ?? [];
    for (const to of ALLOWED_EDGES[from]) {
      if (reserved.includes(to)) continue;
      it(`TELECALLER: ${from} → ${to}`, () => {
        const result = canTransition({ from, to, role: 'TELECALLER' });
        expect(result.ok).toBe(true);
      });
    }
  }

  // The reserved handoff edge is refused, and refused specifically by the
  // ROLE gate (not by graph membership - the edge exists). This is the
  // assertion that stops the hole from silently reopening.
  for (const [from, targets] of Object.entries(HANDOFF_RESERVED)) {
    for (const to of targets) {
      it(`TELECALLER: ${from} → ${to} is ROLE_FORBIDDEN`, () => {
        const result = canTransition({
          from: from as LeadState,
          to: to as LeadState,
          role: 'TELECALLER',
        });
        expect(result.ok).toBe(false);
        expect(result.ok === false && result.code).toBe('ROLE_FORBIDDEN');
      });
    }
  }

  // Out-of-lane `from` may produce INVALID_TRANSITION (edge not in graph,
  // e.g. terminal states have no out-edges) OR ROLE_FORBIDDEN (edge
  // exists but the role can't traverse it). Both are non-ok; the
  // discriminating test is below.
  for (const outOfLane of LEAD_STATES) {
    if (telecallerLane.includes(outOfLane)) continue;
    for (const to of LEAD_STATES) {
      if (to === outOfLane) continue;
      // SPAM -> NEW is the one terminal exit a telecaller may take (owner decision,
      // 2026-12-17): they mark spam, so they undo their own mis-clicks without an
      // admin ticket. Asserted on its own in the SPAM describe below.
      if (outOfLane === 'SPAM' && to === 'NEW') continue;
      it(`TELECALLER: ${outOfLane} → ${to} is non-ok`, () => {
        const result = canTransition({ from: outOfLane, to, role: 'TELECALLER' });
        expect(result.ok).toBe(false);
      });
    }
  }
});

describe('canTransition - SALES_EXEC lane (VISITED → BOOKING_INITIATED)', () => {
  const execLane: readonly LeadState[] = ['VISITED', 'NEGOTIATION', 'BOOKING_INITIATED'];
  for (const from of execLane) {
    for (const to of ALLOWED_EDGES[from]) {
      it(`SALES_EXEC: ${from} → ${to}`, () => {
        const result = canTransition({ from, to, role: 'SALES_EXEC' });
        expect(result.ok).toBe(true);
      });
    }
  }

  // The visit handoff. The exec conducts the visit while the lead is still
  // VISIT_SCHEDULED, so this edge sits outside the lane list. It must be
  // ALLOWED - `VisitsService.updateOutcome` drives it on COMPLETED, and
  // before 2026-09-16 it threw ROLE_FORBIDDEN for a real exec (the only
  // coverage ran as ADMIN, which masked it).
  it('SALES_EXEC: VISIT_SCHEDULED → VISITED is allowed (visit handoff)', () => {
    const result = canTransition({
      from: 'VISIT_SCHEDULED',
      to: 'VISITED',
      role: 'SALES_EXEC',
    });
    expect(result.ok).toBe(true);
  });

  // Repeat visit (2026-10-09): after "Request visit again" the lead is back in
  // VISIT_REQUESTED but the exec still holds it; scheduling the new visit
  // drives VISIT_REQUESTED -> VISIT_SCHEDULED, the exec's second reserved edge.
  it('SALES_EXEC: VISIT_REQUESTED → VISIT_SCHEDULED is allowed (repeat-visit scheduling)', () => {
    const result = canTransition({
      from: 'VISIT_REQUESTED',
      to: 'VISIT_SCHEDULED',
      role: 'SALES_EXEC',
    });
    expect(result.ok).toBe(true);
  });

  it('SALES_EXEC: VISIT_REQUESTED → CONTACTED stays ROLE_FORBIDDEN', () => {
    const result = canTransition({ from: 'VISIT_REQUESTED', to: 'CONTACTED', role: 'SALES_EXEC' });
    expect(result.ok === false && result.code).toBe('ROLE_FORBIDDEN');
  });

  it('VISITED → VISIT_SCHEDULED is not an edge (booking needs a visit row)', () => {
    for (const role of ROLES) {
      const result = canTransition({ from: 'VISITED', to: 'VISIT_SCHEDULED', role });
      expect(result.ok).toBe(false);
    }
  });

  // The exception is exactly one edge. Everything else out of
  // VISIT_SCHEDULED stays refused, so the exec cannot take over the
  // telecaller's re-engagement outcomes (Model C).
  for (const to of ['NO_SHOW', 'RESCHEDULED', 'RNR', 'LOST'] as const) {
    it(`SALES_EXEC: VISIT_SCHEDULED → ${to} is ROLE_FORBIDDEN (telecaller lane)`, () => {
      const result = canTransition({ from: 'VISIT_SCHEDULED', to, role: 'SALES_EXEC' });
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.code).toBe('ROLE_FORBIDDEN');
    });
  }

  for (const outOfLane of LEAD_STATES) {
    if (execLane.includes(outOfLane)) continue;
    if (outOfLane === 'VISIT_SCHEDULED') continue; // covered by the handoff assertions above
    if (outOfLane === 'VISIT_REQUESTED') continue; // exec's repeat-visit edge, asserted above
    for (const to of LEAD_STATES) {
      if (to === outOfLane) continue;
      it(`SALES_EXEC: ${outOfLane} → ${to} is non-ok`, () => {
        const result = canTransition({ from: outOfLane, to, role: 'SALES_EXEC' });
        expect(result.ok).toBe(false);
      });
    }
  }
});

describe('allowedNextStates - UI helper', () => {
  it('TELECALLER on NEW sees the pipeline moves plus every call-attempt outcome', () => {
    // 2026-12-18: the three attempt outcomes are buttons on a NEW lead, because the
    // first thing a rep does is dial. Order follows TRANSITIONS['NEW'].
    const next = allowedNextStates('NEW', 'TELECALLER');
    expect(next).toEqual([
      'CONTACTED',
      'VISIT_REQUESTED',
      'RNR',
      'UNRESPONSIVE',
      'CALL_BACK',
      'LOST',
      'SPAM',
    ]);
  });

  it('SALES_EXEC on NEW sees nothing (out of lane)', () => {
    const next = allowedNextStates('NEW', 'SALES_EXEC');
    expect(next).toEqual([]);
  });

  it('ADMIN on terminal WON sees the re-open path back to non-terminal', () => {
    const next = allowedNextStates('WON', 'ADMIN');
    expect(next).toContain('NEW');
    expect(next).toContain('CONTACTED');
  });

  it('MANAGER on terminal WON sees no re-open', () => {
    const next = allowedNextStates('WON', 'MANAGER');
    expect(next).toEqual([]);
  });
});

// T-WORKLOAD (2026-12-10, owner): "they can do negotiate not create a booking,
// booking will create by manager/admin/owner". The workload set is the routing
// definition of capacity, so it gets the same treatment as the edges: named and
// pinned, not implied.
// T-LEAD-SPAM (2026-12-17, owner): promo messages arrive as leads and burn the
// 30-minute first-touch clock. SPAM is terminal, and its ONE non-admin exit is
// the undo to NEW, because the people who mark spam are the people who mis-mark it.
describe('SPAM - reachable from the pre-visit states only', () => {
  it.each(['NEW', 'CONTACTED', 'VISIT_REQUESTED'] as const)(
    'a telecaller can mark %s as SPAM',
    (from) => {
      const result = canTransition({ from, to: 'SPAM', role: 'TELECALLER' });
      expect(result.ok).toBe(true);
    },
  );

  it.each(['VISIT_SCHEDULED', 'VISITED', 'NEGOTIATION', 'BOOKING_INITIATED', 'WON'] as const)(
    'refuses %s -> SPAM for every role including admin',
    (from) => {
      for (const role of ROLES) {
        const result = canTransition({ from, to: 'SPAM', role });
        expect(result.ok).toBe(false);
      }
    },
  );

  it('is excluded from the telecaller workload', () => {
    expect(TELECALLER_WORKLOAD_STATES).not.toContain('SPAM');
  });
});

describe('SPAM - the undo is SPAM -> NEW, and only that', () => {
  it.each(['TELECALLER', 'MANAGER'] as const)('%s may undo a spam verdict', (role) => {
    const result = canTransition({ from: 'SPAM', to: 'NEW', role });
    expect(result.ok).toBe(true);
  });

  it('refuses the undo for an exec, who never marks spam in the first place', () => {
    const result = canTransition({ from: 'SPAM', to: 'NEW', role: 'SALES_EXEC' });
    expect(result.ok).toBe(false);
  });

  it.each(LEAD_STATES.filter((s) => s !== 'NEW' && s !== 'SPAM'))(
    'refuses SPAM -> %s for the staff roles: a spam lead starts over or stays put',
    (to) => {
      // Admin/OWNER keep their override on every terminal state (WON/LOST/RNR
      // behave the same), so this pins the roles who actually work leads.
      for (const role of ['MANAGER', 'TELECALLER', 'SALES_EXEC'] as const) {
        const result = canTransition({ from: 'SPAM', to, role });
        expect(result.ok).toBe(false);
      }
    },
  );

  it('offers an admin the same reopen list as the other terminal states, without duplicates', () => {
    const next = allowedNextStates('SPAM', 'ADMIN');
    expect(next).toContain('NEW');
    expect(next).toContain('VISIT_REQUESTED');
    expect(new Set(next).size).toBe(next.length);
  });
});

describe('TELECALLER_WORKLOAD_STATES', () => {
  it("counts the states where the next action is the telecaller's", () => {
    for (const state of [
      'NEW',
      'CONTACTED',
      'VISIT_REQUESTED',
      'VISIT_SCHEDULED',
      'VISITED',
      'NEGOTIATION',
      'RESCHEDULED',
      'NO_SHOW',
    ] as const) {
      expect(TELECALLER_WORKLOAD_STATES).toContain(state);
    }
  });

  it("frees the telecaller once the booking is somebody else's to write", () => {
    // bookings.service refuses a TELECALLER at creation, so this lead is no
    // longer holding their capacity.
    expect(TELECALLER_WORKLOAD_STATES).not.toContain('BOOKING_INITIATED');
  });

  it('frees the telecaller on every terminal state', () => {
    for (const state of ['WON', 'LOST', 'SPAM'] as const) {
      expect(TELECALLER_WORKLOAD_STATES).not.toContain(state);
    }
  });

  it('covers every state exactly once - no state is silently unclassified', () => {
    // If a state is added to LeadState and forgotten here, this fails: the
    // choice is deliberate, not by omission.
    // RNR / UNRESPONSIVE / CALL_BACK ARE workload (2026-12-18): "call me back at 6"
    // is the rep's next action, so the only states that free capacity are the
    // booking gate and the terminal ones.
    expect([...TELECALLER_WORKLOAD_STATES].sort()).toEqual(
      LEAD_STATES.filter((s) => !['BOOKING_INITIATED', 'WON', 'LOST', 'SPAM'].includes(s)).sort(),
    );
  });
});
