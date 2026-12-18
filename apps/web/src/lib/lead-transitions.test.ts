import { describe, expect, it } from 'vitest';

import {
  allowedTransitionsFor,
  reopenTargetsFor,
  splitTransitions,
  TERMINAL_STATES,
  TRANSITIONS,
} from './lead-transitions';

describe('splitTransitions', () => {
  it('never offers VISIT_SCHEDULED as a manual move (only Schedule visit books)', () => {
    for (const [status, outgoing] of Object.entries(TRANSITIONS)) {
      const { forward, back } = splitTransitions(status, outgoing);
      expect([...forward, ...back], status).not.toContain('VISIT_SCHEDULED');
    }
  });

  it('never lists a back target among the forward buttons', () => {
    const { forward, back } = splitTransitions('CONTACTED', TRANSITIONS.CONTACTED ?? []);
    expect(back).toEqual(['NEW']);
    expect(forward).not.toContain('NEW');
    expect(forward).toContain('VISIT_REQUESTED');
  });

  it('Visit booked backs out to Visit requested', () => {
    const { forward, back } = splitTransitions(
      'VISIT_SCHEDULED',
      TRANSITIONS.VISIT_SCHEDULED ?? [],
    );
    expect(back).toEqual(['VISIT_REQUESTED']);
    expect(forward).not.toContain('VISIT_REQUESTED');
  });

  it('Visit requested backs out to Contacted', () => {
    expect(splitTransitions('VISIT_REQUESTED', TRANSITIONS.VISIT_REQUESTED ?? []).back).toEqual([
      'CONTACTED',
    ]);
  });

  it('VISITED/NEGOTIATION keep "request again" off the forward buttons (Visit panel owns it)', () => {
    for (const status of ['VISITED', 'NEGOTIATION']) {
      const { forward } = splitTransitions(status, TRANSITIONS[status] ?? []);
      expect(forward).not.toContain('VISIT_REQUESTED');
    }
    expect(splitTransitions('NEGOTIATION', TRANSITIONS.NEGOTIATION ?? []).back).toEqual([
      'VISITED',
    ]);
    expect(splitTransitions('VISITED', TRANSITIONS.VISITED ?? []).back).toEqual([
      'VISIT_REQUESTED',
    ]);
  });

  it('every state except NEW and the terminal states offers a Move back step', () => {
    // SPAM joined the terminal set on 2026-12-17. It has no "Move back" because
    // its single undo (SPAM -> NEW) renders as a forward action, not a rollback.
    // RNR left the terminal set on 2026-12-18 and now has a rollback (to Talked),
    // so it is no longer in this list - only the states with nothing behind them.
    const noBack = new Set(['NEW', 'WON', 'LOST', 'SPAM']);
    for (const [status, outgoing] of Object.entries(TRANSITIONS)) {
      const { back } = splitTransitions(status, outgoing);
      if (noBack.has(status)) {
        expect(back, status).toEqual([]);
      } else {
        expect(back, status).toHaveLength(1);
      }
    }
  });
});

// T-LEAD-SPAM (2026-12-17): the web mirror of the server's SPAM rules. Drift here
// means a button the server rejects, or a missing undo on a mis-clicked verdict.
describe('SPAM - mirror of the server rules', () => {
  it('is terminal and its only edge is the undo to NEW', () => {
    expect(TERMINAL_STATES).toContain('SPAM');
    expect(TRANSITIONS.SPAM).toEqual(['NEW']);
  });

  it('is offered from the pre-visit states, not from a booked or won deal', () => {
    for (const status of ['NEW', 'CONTACTED', 'VISIT_REQUESTED']) {
      expect(TRANSITIONS[status]).toContain('SPAM');
    }
    for (const status of ['VISIT_SCHEDULED', 'VISITED', 'NEGOTIATION', 'BOOKING_INITIATED']) {
      expect(TRANSITIONS[status]).not.toContain('SPAM');
    }
  });

  it('shows the undo to the telecaller who marked it, and to nobody in the exec lane', () => {
    expect(allowedTransitionsFor('NEW', 'TELECALLER')).toContain('SPAM');
    expect(allowedTransitionsFor('SPAM', 'TELECALLER')).toEqual(['NEW']);
    expect(allowedTransitionsFor('SPAM', 'MANAGER')).toEqual(['NEW']);
    expect(allowedTransitionsFor('SPAM', 'SALES_EXEC')).toEqual([]);
  });

  it('is not reopened through the admin list beyond the states other terminals use', () => {
    // Same list as WON/LOST/RNR: reopening a spam lead into a half-worked state
    // would fabricate a history, so the admin path matches the trio exactly.
    expect(reopenTargetsFor('SPAM', 'ADMIN')).toEqual(reopenTargetsFor('WON', 'ADMIN'));
  });
});

describe('allowedTransitionsFor - repeat visit', () => {
  it('exec may request again from VISITED and schedule from VISIT_REQUESTED', () => {
    expect(allowedTransitionsFor('VISITED', 'SALES_EXEC')).toContain('VISIT_REQUESTED');
    expect(allowedTransitionsFor('VISIT_REQUESTED', 'SALES_EXEC')).toEqual(['VISIT_SCHEDULED']);
  });

  it('telecaller works the exec lane too (2026-12-08)', () => {
    // Owner: "make sure telecaller can do both telecaller and sales_exec work".
    // The server's lead machine widened the same way, so hiding these here
    // would bring back the hidden-button/working-API drift fixed on 2026-12-04.
    expect(allowedTransitionsFor('VISITED', 'TELECALLER')).toContain('NEGOTIATION');
    expect(allowedTransitionsFor('NEGOTIATION', 'TELECALLER')).toContain('BOOKING_INITIATED');
  });

  it('telecaller MAY drive the visit handoff (VISIT_SCHEDULED → VISITED)', () => {
    // 2026-12-04 (owner): "a telecaller can do the work for a sales exec as
    // well". The server's lead machine allows this edge and the visit outcome
    // depends on it, so the lead page must offer it. Pinned here because this
    // file is the web's own copy of the lanes and it drifted once already.
    expect(allowedTransitionsFor('VISIT_SCHEDULED', 'TELECALLER')).toContain('VISITED');
    // The rest of their lane is untouched.
    for (const to of ['NO_SHOW', 'RESCHEDULED', 'RNR', 'LOST']) {
      expect(allowedTransitionsFor('VISIT_SCHEDULED', 'TELECALLER')).toContain(to);
    }
  });
});

describe('reopenTargetsFor - admin Reopen on closed leads', () => {
  it('offers reopen targets to ADMIN/OWNER on WON, LOST and SPAM', () => {
    // RNR is no longer terminal (2026-12-18), so it needs no reopen - the rep can
    // move it on directly.
    for (const status of ['WON', 'LOST', 'SPAM']) {
      for (const role of ['ADMIN', 'OWNER']) {
        const targets = reopenTargetsFor(status, role);
        expect(targets.length, `${role}/${status}`).toBeGreaterThan(0);
        expect(targets).not.toContain('VISIT_SCHEDULED');
      }
    }
  });

  it('offers nothing to other roles or on open leads', () => {
    for (const role of ['MANAGER', 'TELECALLER', 'SALES_EXEC', undefined]) {
      expect(reopenTargetsFor('LOST', role)).toEqual([]);
    }
    expect(reopenTargetsFor('NEGOTIATION', 'ADMIN')).toEqual([]);
  });

  it('every reopen target is a legal admin reopen on the backend (non-terminal)', () => {
    // TERMINAL_STATES from the module, not a hand-typed trio: a reopen target
    // must not itself be closed, and the literal version silently accepted SPAM
    // once SPAM became terminal.
    for (const t of reopenTargetsFor('LOST', 'ADMIN')) {
      expect(TERMINAL_STATES).not.toContain(t);
    }
  });
});
